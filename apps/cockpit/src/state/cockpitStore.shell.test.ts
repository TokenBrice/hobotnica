import type { WireOrchestrationV2ThreadProjection } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FakeWebSocket } from "../testUtils/FakeWebSocket.ts";
import {
  T0,
  makeThreadShell,
  makeCommandProjection,
  socketRpcClient,
  makeStoreHarness,
  makeLaunchHarness,
  syncLaunchShell,
  makeConnectedStore as connectedStore,
} from "../testUtils/cockpitStoreHarness.ts";
import {
  CODEX_SOL_THREAD,
  makeActiveRun,
  makeMemoryStorage,
  makeProjection,
} from "../testUtils/cockpitDataFixtures.ts";
import { deriveAttentionInbox } from "./attentionInbox.ts";
import { createTestCockpitStore as createCockpitStore } from "../testUtils/cockpitStoreHarness.ts";
import type { CockpitStoreDependencies } from "./store/types.ts";
import { createInitialShellState } from "./shellReducer.ts";
import { readPersistedDrafts } from "./localPersistence.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import { validateCockpitUiCommand } from "./store/storeHelpers.ts";
import { getVoiceLevelSnapshot, getVoiceSnapshot } from "./voiceSession.ts";

describe("cockpitStore shell, settled pagination, attention links, and UI commands", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resumes from a certified filtered replay and keeps naming its project identities", async () => {
    const fetchShellSnapshot = vi
      .fn<NonNullable<CockpitStoreDependencies["fetchShellSnapshot"]>>()
      .mockResolvedValue({
        schemaVersion: 2,
        snapshotSequence: 20,
        projects: [],
        threads: [],
        archivedThreads: [],
        projectIdentities: "digest",
      });
    const { createStore, initialize } = makeStoreHarness({ fetchShellSnapshot });
    const store = createStore();
    const ws = await initialize(store);
    const subscriptions = () => ws.findRequests("orchestration.subscribeShell");
    const receive = (values: ReadonlyArray<Record<string, unknown>>) =>
      ws.receiveJson({ _tag: "Chunk", requestId: subscriptions().at(-1)!.id, values });
    receive([{ kind: "snapshot-required" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions().at(-1)!.payload).toMatchObject({
      afterSequence: 20,
      knownProjectIdentities: "digest",
    });
    receive([{ kind: "synchronized", throughSequence: 900 }]);
    expect(store.getState().shell).toMatchObject({ cursor: 900, synchronized: true });

    ws.receiveJson({
      _tag: "Exit",
      requestId: subscriptions().at(-1)!.id,
      exit: { _tag: "Success" },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscriptions()).toHaveLength(3);
    expect(subscriptions().at(-1)!.payload).toMatchObject({
      afterSequence: 900,
      knownProjectIdentities: "digest",
    });
    store.getState().reset();
  });

  it("keeps a manual selection when a pending thread link resolves", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    try {
      const ws = await initialize(store);
      syncLaunchShell(ws);
      store.getState().openThreadLink("old");
      expect(fetch).toHaveBeenCalledOnce();
      store.getState().selectThread("manual");
      pending.resolve(
        Response.json({ snapshotSequence: 10, projection: makeCommandProjection("old") }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().activeThreadId).toBe("manual");
    } finally {
      fetch.mockRestore();
      store.getState().reset();
    }
  });

  it("keeps live updates and removals ahead of stale rows in the same settled page", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    const ws = await initialize(store);
    const requestId = ws.findRequests("orchestration.subscribeShell")[0]!.id;
    const older = (id: string) =>
      makeThreadShell(id, { settledOverride: "settled", settledAt: "2026-10-01T00:00:00.000Z" });
    ws.receiveJson({
      _tag: "Chunk",
      requestId,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 100,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: T0,
              asOfSequence: 100,
              counts: [{ projectId: "proj-1", count: 3 }],
            },
          },
        },
      ],
    });
    const load = store.getState().loadOlderSettledThreads();
    ws.receiveJson({
      _tag: "Chunk",
      requestId,
      values: [
        { kind: "thread.removed", location: "active", sequence: 102, threadId: "gone" },
        {
          kind: "thread.updated",
          location: "active",
          sequence: 103,
          thread: makeThreadShell("changed", { title: "newer" }),
        },
      ],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: ws.findRequests("orchestration.getOlderSettledThreads")[0]!.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 101,
          threads: ["gone", "changed", "untouched"].map(older),
          counts: [],
          nextCursor: null,
        },
      },
    });
    await load;
    const { threadsById, olderSettledCursor } = store.getState().shell;
    expect(threadsById.gone).toBeUndefined();
    expect(threadsById.changed?.title).toBe("newer");
    expect(threadsById.untouched).toBeDefined();
    expect(olderSettledCursor).toBeNull();
    store.getState().reset();
  });

  it("keeps a watch refresh ahead of an older-settled page without moving the cursor", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();
    const ws = await initialize(store);
    const receive = (...values: ReadonlyArray<Record<string, unknown>>) =>
      ws.receiveJson({
        _tag: "Chunk",
        requestId: ws.findRequests("orchestration.subscribeShell")[0]!.id,
        values,
      });
    const updated = (sequence: number, id: string, title: string) => ({
      kind: "thread.updated",
      location: "active",
      sequence,
      thread: makeThreadShell(id, { title }),
    });
    receive({
      kind: "snapshot",
      snapshot: {
        schemaVersion: 2,
        snapshotSequence: 100,
        projects: [],
        threads: [],
        archivedThreads: [],
        olderSettled: {
          before: T0,
          asOfSequence: 100,
          counts: [{ projectId: "proj-1", count: 4 }],
        },
      },
    });
    const load = store.getState().loadOlderSettledThreads();
    receive(
      updated(0, "refreshed", "refresh"),
      updated(101, "event-then-refresh", "event"),
      updated(0, "event-then-refresh", "refresh"),
      updated(0, "refresh-then-event", "refresh"),
      updated(102, "refresh-then-event", "event"),
      { kind: "thread.removed", location: "active", sequence: 0, threadId: "gone" },
    );
    expect(store.getState().shell.cursor).toBe(102);
    ws.receiveJson({
      _tag: "Exit",
      requestId: ws.findRequests("orchestration.getOlderSettledThreads")[0]!.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 105,
          threads: ["refreshed", "event-then-refresh", "refresh-then-event", "gone", "paged"].map(
            (id) => makeThreadShell(id, { title: "stale", settledOverride: "settled" }),
          ),
          counts: [],
          nextCursor: null,
        },
      },
    });
    await load;
    const { threadsById, cursor } = store.getState().shell;
    expect(
      Object.fromEntries(Object.values(threadsById).map((thread) => [thread.id, thread.title])),
    ).toEqual({
      refreshed: "refresh",
      "event-then-refresh": "refresh",
      "refresh-then-event": "event",
      paged: "stale",
    });
    expect(cursor).toBe(102);
    store.getState().reset();
  });

  it.each([false, true])(
    "dispatches a single manual continuation without a follow-up queue.resume (reset: %s)",
    async (reset) => {
      const store = makeStoreHarness().createStore();
      const threadId = "background";
      const source = makeActiveRun(threadId, "stopped");
      const projection = makeProjection(
        threadId,
        {
          runs: [
            { ...source, status: "interrupted" },
            { ...source, id: "held", ordinal: 2, status: "queued", queueHeld: true },
          ],
        },
        CODEX_SOL_THREAD,
      );
      const accepted = Promise.withResolvers<{ sequence: number }>();
      const dispatchCommand = vi.fn().mockReturnValueOnce(accepted.promise);
      const background = { ...store.getState().activeThread, threadId, projection };
      store.setState({
        activeThreadId: "foreground",
        rootThreadsById: { [threadId]: background },
        dispatchCommand,
      });
      const input = { ...projection.thread, threadId, sourceRunId: source.id };
      const pending = store.getState().resumeStoppedRun(input);
      await store.getState().resumeStoppedRun(input);
      expect(dispatchCommand).toHaveBeenCalledOnce();
      expect(dispatchCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          type: "message.dispatch",
          manualContinuationOfRunId: source.id,
          text: "",
          attachments: [],
          createdBy: "user",
          modelSelection: projection.thread.modelSelection,
          messageId: expect.stringMatching(/^msg-/u),
          dispatchMode: { type: "start_immediately" },
        }),
      );
      if (reset) {
        store.getState().reset();
        store.setState({ rootThreadsById: { [threadId]: background }, dispatchCommand });
      }
      accepted.resolve({ sequence: 1 });
      await pending;
      expect(dispatchCommand).toHaveBeenCalledOnce();
      expect(store.getState().resumingThreads.size).toBe(0);
      store.getState().reset();
    },
  );

  it("validates cockpit.subscribeUiCommands payloads and reconciles early focus commands once metadata arrives", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    const uiCmdReq = ws.findRequests("cockpit.subscribeUiCommands")[0]!;
    const telemetryReq = ws.findRequests("orchestration.subscribeSubagentTelemetry")[0]!;

    // 1. Malformed or prototype-polluting UI command payloads must be ignored completely.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        null,
        { type: "bogus", threadId: "thread-1", issuedAtMs: 1 },
        { type: "focus", threadId: "   ", issuedAtMs: 2 },
        { type: "focus", threadId: "__proto__", issuedAtMs: 3 },
        { type: "focus", threadId: "constructor", issuedAtMs: 4 },
        { type: "focus", threadId: "prototype", issuedAtMs: 5 },
      ],
    });
    expect(store.getState().activeThreadId).toBeNull();

    // 2. Early focus command with subagentId before metadata arrives opens tentative target and reconciles when telemetry lands.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-early",
          subagentId: "sub-early",
          childThreadId: "   ",
          issuedAtMs: 100,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-early");
    expect(store.getState().inspectedChild.target).toEqual({
      key: "sub-early",
      owningThreadId: "thread-early",
      subagentId: "sub-early",
      childThreadId: null,
      origin: "provider_native",
    });

    // Telemetry later delivers the real origin + childThreadId -> auto-reconciles and starts live subscribeThread!
    ws.receiveJson({
      _tag: "Chunk",
      requestId: telemetryReq.id,
      values: [
        {
          type: "upsert",
          serverTimeMs: 200,
          entries: [
            {
              key: "child-early",
              subagentId: "sub-early",
              owningThreadId: "thread-early",
              parentThreadId: "thread-early",
              childThreadId: "child-early",
              origin: "app_owned",
              waveId: "run-1:wave-1",
              role: "reviewer",
              title: "Early Reviewer",
              providerDriver: "codex",
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              nativeSessionId: null,
              cwd: "/repo",
              projectName: "Repo",
              phase: "thinking",
              activeToolName: null,
              currentActivityLabel: null,
              latestSnippet: null,
              workingSet: [],
              planProgress: null,
              tokenUsage: null,
              pendingActions: [],
              startedAtMs: 150,
              updatedAtMs: 200,
              completedAtMs: null,
            },
          ],
        },
      ],
    });
    expect(store.getState().inspectedChild.target).toEqual({
      key: "child-early",
      owningThreadId: "thread-early",
      subagentId: "sub-early",
      childThreadId: "child-early",
      origin: "app_owned",
    });
    expect(
      ws
        .findRequests("orchestration.subscribeThread")
        .some((r) => r.payload.threadId === "child-early"),
    ).toBe(true);

    // 3. Manual inspectSubagent clears pendingFocus so late-arriving metadata does not hijack the inspector.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-early",
          subagentId: "sub-late-cancelled",
          childThreadId: null,
          issuedAtMs: 300,
        },
      ],
    });
    store.getState().inspectSubagent({
      key: "child-manual",
      owningThreadId: "thread-early",
      subagentId: "sub-manual",
      childThreadId: "child-manual",
      origin: "app_owned",
    });
    ws.receiveJson({
      _tag: "Chunk",
      requestId: telemetryReq.id,
      values: [
        {
          type: "upsert",
          serverTimeMs: 400,
          entries: [
            {
              key: "child-late-cancelled",
              subagentId: "sub-late-cancelled",
              owningThreadId: "thread-early",
              parentThreadId: "thread-early",
              childThreadId: "child-late-cancelled",
              origin: "app_owned",
              waveId: "run-1:wave-1",
              role: "reviewer",
              title: "Late Cancelled",
              providerDriver: "codex",
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              nativeSessionId: null,
              cwd: "/repo",
              projectName: "Repo",
              phase: "thinking",
              activeToolName: null,
              currentActivityLabel: null,
              latestSnippet: null,
              workingSet: [],
              planProgress: null,
              tokenUsage: null,
              pendingActions: [],
              startedAtMs: 350,
              updatedAtMs: 400,
              completedAtMs: null,
            },
          ],
        },
      ],
    });
    expect(store.getState().inspectedChild.target?.key).toBe("child-manual");

    // 4. Early focus also reconciles via loadThreadSubagents and activeThread.projection.subagents.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-from-subagents",
          subagentId: "sub-from-summary",
          childThreadId: null,
          issuedAtMs: 500,
        },
      ],
    });
    const subagentsReq = ws
      .findRequests("orchestration.getThreadSubagents")
      .find((r) => r.payload.threadId === "thread-from-subagents")!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: subagentsReq.id,
      exit: {
        _tag: "Success",
        value: {
          entries: [
            {
              key: "child-from-summary",
              subagentId: "sub-from-summary",
              threadId: "thread-from-subagents",
              runId: "run-5",
              origin: "provider_native",
              driver: "claudeAgent",
              providerInstanceId: "claudeAgent",
              childThreadId: "child-from-summary",
              waveId: "run-5:wave-1",
              role: "reviewer",
              title: "Claude Child",
              model: "claude-opus-5-5",
              status: "running",
              phase: "thinking",
              promptPreview: "Review",
              resultPreview: null,
              activeToolName: null,
              currentActivityLabel: null,
              latestSnippet: null,
              pendingActionCount: 0,
              startedAtMs: 450,
              updatedAtMs: 500,
              completedAtMs: null,
            },
          ],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    expect(store.getState().inspectedChild.target).toEqual({
      key: "child-from-summary",
      owningThreadId: "thread-from-subagents",
      subagentId: "sub-from-summary",
      childThreadId: "child-from-summary",
      origin: "provider_native",
    });
    expect(
      ws
        .findRequests("orchestration.subscribeThread")
        .some((r) => r.payload.threadId === "child-from-summary"),
    ).toBe(true);

    // Reconcile via activeThread.projection snapshot.
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-from-proj",
          subagentId: "sub-from-proj",
          childThreadId: null,
          issuedAtMs: 600,
        },
      ],
    });
    const projSubReq = ws
      .findRequests("orchestration.subscribeThread")
      .find((r) => r.payload.threadId === "thread-from-proj")!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: projSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: {
            ...makeCommandProjection("thread-from-proj"),
            subagents: [
              {
                id: "sub-from-proj",
                threadId: "thread-from-proj",
                runId: "run-6",
                parentNodeId: "node-1",
                origin: "app_owned",
                createdBy: "agent",
                driver: "codex",
                providerInstanceId: "codex",
                providerThreadId: null,
                childThreadId: "child-from-proj",
                nativeTaskRef: null,
                prompt: "Work",
                title: "Proj Child",
                model: "gpt-6.1-sol",
                status: "running",
                result: null,
                startedAt: T0,
                completedAt: null,
                updatedAt: T0,
              },
            ],
          },
        },
      ],
    });
    expect(store.getState().inspectedChild.target).toEqual({
      key: "child-from-proj",
      owningThreadId: "thread-from-proj",
      subagentId: "sub-from-proj",
      childThreadId: "child-from-proj",
      origin: "app_owned",
    });
    expect(
      ws
        .findRequests("orchestration.subscribeThread")
        .some((r) => r.payload.threadId === "child-from-proj"),
    ).toBe(true);

    // 5. Root focus commands (childThreadId === null && (subagentId === null || subagentId === threadId))
    //    only select the root thread and NEVER open the child inspector or request native child work.
    const nativeCountBeforeRootFocus = ws.findRequests("orchestration.getNativeChildWork").length;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-root-self",
          subagentId: "thread-root-self",
          childThreadId: null,
          issuedAtMs: 700,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-root-self");
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(ws.findRequests("orchestration.getNativeChildWork")).toHaveLength(
      nativeCountBeforeRootFocus,
    );

    // Open a child inspector on the same thread, then send root focus with subagentId: null -> closes inspector cleanly.
    store.getState().inspectSubagent({
      key: "child-on-root-self",
      owningThreadId: "thread-root-self",
      subagentId: "sub-on-root-self",
      childThreadId: "child-on-root-self",
      origin: "app_owned",
    });
    store.getState().setHalfTileMode("inspect");
    expect(store.getState().inspectedChild.target).not.toBeNull();

    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          threadId: "thread-root-self",
          subagentId: null,
          childThreadId: null,
          issuedAtMs: 800,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-root-self");
    expect(store.getState().inspectedChild.target).toBeNull();
    expect(store.getState().halfTileMode).toBe("orchestrate");
    expect(ws.findRequests("orchestration.getNativeChildWork")).toHaveLength(
      nativeCountBeforeRootFocus,
    );

    store.getState().reset();
  });

  it("resolves cold and reconnecting Needs You links once against the synchronized shell", async () => {
    const { createStore, initialize, sockets } = makeStoreHarness({
      bootstrapLocalAuth: async () => ({
        authenticated: true,
        mode: "local",
        pendingAttention: true,
      }),
    });
    const store = createStore();
    const synchronize = (socket: FakeWebSocket, sequence: number, oldest: string) => {
      const request = socket.findRequests("orchestration.subscribeShell")[0]!;
      socket.receiveJson({
        _tag: "Chunk",
        requestId: request.id,
        values: [
          {
            kind: "snapshot",
            snapshot: {
              schemaVersion: 2,
              snapshotSequence: sequence,
              projects: [],
              threads: ["first", "second"].map((id) =>
                makeThreadShell(id, {
                  pendingOperatorActions: [
                    {
                      id: `approval-${id}`,
                      kind: "approval",
                      summary: "Review",
                      createdAt: id === oldest ? "2026-04-11T11:00:00Z" : "2026-04-11T12:00:00Z",
                    },
                  ],
                }),
              ),
              archivedThreads: [],
            },
          },
          { kind: "synchronized" },
        ],
      });
    };
    const first = await initialize(store);
    expect(store.getState().activeThreadId).toBeNull();
    synchronize(first, 10, "second");
    expect(store.getState().focusNeedsYouTarget.requestId).toBe("approval-second");
    first.dropConnection();
    store.getState().openOldestAttention();
    expect(store.getState().focusNeedsYouNonce).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    const next = sockets[1]!;
    next.open();
    expect(next.findRequests("cockpit.subscribeUiCommands")[0]?.payload).toMatchObject({
      visible: document.visibilityState !== "hidden",
      focused: document.hasFocus(),
    });
    synchronize(next, 11, "first");
    expect(store.getState().focusNeedsYouTarget.requestId).toBe("approval-first");
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    synchronize(next, 12, "second");
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    store.getState().reset();
  });

  it("waits for the authenticated shell and opens the oldest attention card on a warm link", async () => {
    const { createStore, initialize } = makeLaunchHarness("cold");
    const store = createStore();
    const ws = await initialize(store);
    expect(store.getState().activeThreadId).toBeNull();
    const request = ws.findRequests("orchestration.subscribeShell")[0]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: request.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 10,
            projects: [],
            threads: [
              makeThreadShell("cold"),
              makeThreadShell("review:seat", {
                pendingOperatorActions: [
                  {
                    id: "new",
                    kind: "approval",
                    summary: "New",
                    createdAt: "2026-04-11T12:00:00Z",
                  },
                  {
                    id: "old",
                    kind: "approval",
                    summary: "Old",
                    createdAt: "2026-04-11T11:00:00Z",
                  },
                ],
              }),
            ],
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ],
    });
    expect(store.getState().activeThreadId).toBe("cold");
    expect(store.getState().attentionReturnPoint).toBeNull();

    store.getState().openThreadLink("review:seat");
    expect(store.getState().activeThreadId).toBe("review:seat");
    expect(store.getState().focusNeedsYouTarget.requestId).toBe("old");
    expect(store.getState().attentionReturnPoint?.threadId).toBe("cold");
    store.getState().reset();
  });

  it("keeps a primary approval actionable after eight older questions fill the shell summaries", () => {
    const thread = makeThreadShell("review", {
      pendingRuntimeRequest: {
        id: "new-approval",
        kind: "file-change",
        createdAt: "2026-04-11T12:00:00.000Z",
      },
      pendingOperatorActionCount: 9,
      pendingOperatorActions: Array.from({ length: 8 }, (_, index) => ({
        id: `question-${index}`,
        kind: "question",
        createdAt: "2026-04-11T11:00:00.000Z",
        summary: "Question awaiting response",
      })),
    });
    const rows = deriveAttentionInbox({
      ...createInitialShellState(),
      threadsById: { [thread.id]: thread },
    });
    expect(rows).toHaveLength(9);
    expect(rows.at(-1)).toMatchObject({
      action: { id: "new-approval", kind: "approval" },
      destination: thread.id,
      focus: { requestId: "new-approval", sourceAction: { threadId: thread.id, kind: "approval" } },
    });
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ] as const)(
    "restores exact Compare scope after the snapshot (abandoned %s, missing task %s)",
    async (abandon, missing) => {
      const socket = new FakeWebSocket();
      const store = createCockpitStore({
        storage: makeMemoryStorage(),
        bootstrapLocalAuth: async () => ({ authenticated: true, mode: "local" }),
        fetchAuthSession: async () => ({ authenticated: true, mode: "local" }),
        createRpcClient: socketRpcClient(() => socket),
      });
      await store.getState().initialize();
      socket.open();
      store.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { origin: makeThreadShell("origin"), review: makeThreadShell("review") },
        },
      }));
      const seatKeys = missing ? ["child-a", "child-b", "child-c"] : ["child-a", "child-b"];
      const projection: WireOrchestrationV2ThreadProjection = {
        ...makeCommandProjection("origin"),
        subagents: seatKeys.map((childThreadId) => ({
          id: `seat-${childThreadId}`,
          threadId: "origin",
          runId: "run-1",
          parentNodeId: "node-1",
          origin: "app_owned",
          createdBy: "agent",
          driver: "codex",
          providerInstanceId: "codex",
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Review",
          title: childThreadId,
          model: "gpt-6.1-sol",
          status: "running",
          result: null,
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
        })),
      };
      const sendOriginSnapshot = (returning = false) => {
        const request = socket
          .findRequests("orchestration.subscribeThread")
          .findLast(({ payload }) => payload.threadId === "origin")!;
        socket.receiveJson({
          _tag: "Chunk",
          requestId: request.id,
          values: [
            {
              kind: "snapshot",
              snapshotSequence: 10,
              projection:
                returning && missing
                  ? { ...projection, subagents: projection.subagents.slice(0, 2) }
                  : projection,
            },
          ],
        });
      };
      store.getState().selectThread("origin");
      sendOriginSnapshot();
      store.getState().openCompareWithKeys("origin", seatKeys);
      store.getState().jumpToAttention("review");
      store.getState().returnToInterruptedWork();
      expect(store.getState().activeThread.projection).toBeNull();
      expect(store.getState().compareOpen).toBe(false);
      if (abandon) store.getState().setActiveLens("grid");
      sendOriginSnapshot(true);
      if (missing) expect(store.getState().compareOrigin?.tasks["child-c"]).toBe("seat-child-c");
      expect(store.getState().activeLens).toBe(abandon ? "grid" : "council");
      expect(store.getState().compareOpen).toBe(!abandon);
      expect(store.getState().compareSeatKeysByThreadId.origin).toEqual(
        abandon ? undefined : seatKeys,
      );
      store.getState().reset();
    },
  );

  it.each(["origin", "sibling"] as const)(
    "never restores a deleted %s between command acceptance and the shell event",
    async (threadId) => {
      const { createStore, initialize } = makeLaunchHarness();
      const store = createStore();
      const ws = await initialize(store);
      syncLaunchShell(ws);
      const threads = ["origin", "sibling", "review"].map((id) => makeThreadShell(id));
      store.setState((state) => ({
        shell: { ...state.shell, threadsById: Object.fromEntries(threads.map((t) => [t.id, t])) },
      }));
      const state = store.getState();
      state.selectThread("origin");
      state.openThreadBeside("sibling");
      state.selectThread("origin");
      state.jumpToAttention("review");
      const deletion = state.dispatchCommand({
        type: "thread.delete",
        commandId: "delete-" + threadId,
        threadId,
      });
      ws.receiveJson({
        _tag: "Exit",
        requestId: ws.findRequests("orchestration.dispatchCommand")[0]!.id,
        exit: { _tag: "Success", value: { sequence: 11 } },
      });
      await deletion;
      expect(store.getState().shell.threadsById[threadId]).toBeDefined();
      state.returnToInterruptedWork();
      const survivor = threadId === "origin" ? "sibling" : "origin";
      expect(store.getState().workspace.order).toEqual([survivor]);
      expect(store.getState().activeThreadId).toBe(survivor);
      expect(store.getState().attentionReturnPoint).toBeNull();
      store.getState().reset();
    },
  );

  it("returns to the original thread across chained jumps and reads its current draft", () => {
    const store = createCockpitStore({ storage: makeMemoryStorage(), getViewportWidth: () => 900 });
    const threads = ["original", "review", "secret", "child"].map((id) => makeThreadShell(id));
    store.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      },
      activeThreadId: "original",
      fleetOpenByThreadId: { original: true },
    }));
    const inspector = {
      key: "child",
      childThreadId: "child",
      subagentId: "sub-1",
      owningThreadId: "original",
      origin: "app_owned" as const,
    };
    store.getState().inspectSubagent(inspector);
    store.getState().setInspectorTab("tools");
    store.getState().setHalfTileMode("inspect");
    store.getState().updateThreadDraft("original", (draft) => ({ ...draft, text: "Before jump" }));
    store.getState().jumpToAttention("review");
    const first = store.getState().attentionReturnPoint;
    store.getState().jumpToAttention("secret");
    expect(store.getState().attentionReturnPoint).toBe(first);

    store.getState().updateThreadDraft("original", (draft) => ({ ...draft, text: "Latest draft" }));
    expect(store.getState().globalNeedsYouCount).toBe(0);
    store.getState().returnToInterruptedWork();
    const restored = store.getState();
    expect(restored.activeThreadId).toBe("original");
    expect(restored.draftsByThreadId[first!.draftKey]?.text).toBe("Latest draft");
    expect(restored.inspectedChild.target).toEqual(inspector);
    expect(restored.inspectorTab).toBe("tools");
    expect(restored.halfTileMode).toBe("inspect");
    expect(restored.fleetOpenByThreadId.original).toBe(true);
    expect(restored.attentionReturnPoint).toBeNull();

    store.getState().jumpToAttention("review");
    store.setState((state) => {
      const { original: _removed, ...threadsById } = state.shell.threadsById;
      return { shell: { ...state.shell, threadsById } };
    });
    store.getState().returnToInterruptedWork();
    expect(store.getState().activeThreadId).toBe("review");
    expect(store.getState().attentionReturnPoint).toBeNull();
    expect(store.getState().lastError).toContain("no longer available");
    store.getState().reset();
  });

  it("auto-skips already-loaded pages on All-projects Show 25 more and advances multi-project scope cursors cleanly", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    const shellSubReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    const baseMs = Date.parse("2026-11-20T00:00:00.000Z");
    const cut = new Date(baseMs + 30 * 60_000).toISOString();
    // 25 newer rows in Project A + 1 older row in Project B.
    const projARows = Array.from({ length: 25 }, (_, idx) => {
      const rank = 25 - idx;
      const ts = new Date(baseMs + (rank + 1) * 60_000).toISOString();
      return makeThreadShell(`old-a-${String(rank).padStart(2, "0")}`, {
        projectId: "proj-a",
        settledOverride: "settled",
        settledAt: ts,
        updatedAt: ts,
      });
    });
    const projBRow = makeThreadShell("old-b-01", {
      projectId: "proj-b",
      settledOverride: "settled",
      settledAt: new Date(baseMs + 60_000).toISOString(),
      updatedAt: new Date(baseMs + 60_000).toISOString(),
    });

    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 10,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: cut,
              asOfSequence: 10,
              counts: [
                { projectId: "proj-a", count: 25 },
                { projectId: "proj-b", count: 1 },
              ],
            },
          },
        },
      ],
    });

    // 1. Pre-load Project A's 25 rows via Project A scope.
    const loadA = store.getState().loadOlderSettledThreads(["proj-a"], 25);
    const reqA = ws.findRequests("orchestration.getOlderSettledThreads")[0]!;
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 11, threads: projARows, counts: [] },
      },
    });
    await loadA;
    expect(store.getState().shell.threadsById["old-a-25"]).toBeDefined();
    expect(store.getState().shell.threadsById["old-b-01"]).toBeUndefined();

    // Skip the unreadable page and the duplicate Project A page in one load.
    const loadAll = store.getState().loadOlderSettledThreads(undefined, 25);
    const reqAll1 = ws.findRequests("orchestration.getOlderSettledThreads")[1]!;
    expect(reqAll1.payload).toEqual({ before: { settledAt: cut }, limit: 25 });
    const scanCursor = {
      settledAt: new Date(baseMs + 27 * 60_000).toISOString(),
      threadId: "unreadable",
    };
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqAll1.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 12, threads: [], counts: [], nextCursor: scanCursor },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const reqDuplicate = ws.findRequests("orchestration.getOlderSettledThreads")[2]!;
    expect(reqDuplicate.payload).toEqual({ before: scanCursor, limit: 25 });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqDuplicate.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 12, threads: projARows, counts: [] },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const reqAll2 = ws.findRequests("orchestration.getOlderSettledThreads")[3]!;
    expect(reqAll2.payload).toEqual({
      before: { settledAt: projARows.at(-1)!.settledAt!, threadId: projARows.at(-1)!.id },
      limit: 25,
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqAll2.id,
      exit: {
        _tag: "Success",
        value: { snapshotSequence: 13, threads: [projBRow], counts: [] },
      },
    });
    await loadAll;

    expect(store.getState().shell.threadsById["old-b-01"]?.id).toBe("old-b-01");
    expect(store.getState().shell.olderSettledCursor).toBeNull();
    expect(store.getState().shell.olderSettledLoading).toBe(false);

    // 3. Repeated multi-project loadOlderSettledThreads(["proj-a", "proj-b"]) advances its composite scope cursor cleanly.
    const cut2 = "2026-11-27T00:00:00.000Z";
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 20,
            projects: [],
            threads: [],
            archivedThreads: [],
            olderSettled: {
              before: cut2,
              asOfSequence: 20,
              counts: [
                { projectId: "proj-a", count: 2 },
                { projectId: "proj-b", count: 1 },
              ],
            },
          },
        },
      ],
    });

    const multi1 = store.getState().loadOlderSettledThreads(["proj-a", "proj-b"], 2);
    const reqM1 = ws.findRequests("orchestration.getOlderSettledThreads")[4]!;
    expect(reqM1.payload).toEqual({
      before: { settledAt: cut2 },
      limit: 2,
      projectIds: ["proj-a", "proj-b"],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqM1.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 21,
          threads: [
            makeThreadShell("m-1", {
              projectId: "proj-a",
              settledOverride: "settled",
              settledAt: "2026-11-26T10:00:00.000Z",
            }),
            makeThreadShell("m-2", {
              projectId: "proj-b",
              settledOverride: "settled",
              settledAt: "2026-11-26T09:00:00.000Z",
            }),
          ],
          counts: [],
        },
      },
    });
    await multi1;

    const multi2 = store.getState().loadOlderSettledThreads(["proj-b", "proj-a"], 2);
    const reqM2 = ws.findRequests("orchestration.getOlderSettledThreads")[5]!;
    expect(reqM2.payload).toEqual({
      before: { settledAt: "2026-11-26T09:00:00.000Z", threadId: "m-2" },
      limit: 2,
      projectIds: ["proj-b", "proj-a"],
    });
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqM2.id,
      exit: {
        _tag: "Success",
        value: {
          snapshotSequence: 22,
          threads: [
            makeThreadShell("m-3", {
              projectId: "proj-a",
              settledOverride: "settled",
              settledAt: "2026-11-26T08:00:00.000Z",
            }),
          ],
          counts: [],
        },
      },
    });
    await multi2;

    expect(store.getState().shell.olderSettledCursorsByProjectId['["proj-a","proj-b"]']).toBeNull();
    const requestCountBeforeNoop = ws.findRequests("orchestration.getOlderSettledThreads").length;
    await store.getState().loadOlderSettledThreads(["proj-a", "proj-b"], 2);
    expect(ws.findRequests("orchestration.getOlderSettledThreads")).toHaveLength(
      requestCountBeforeNoop,
    );

    store.getState().reset();
  });

  it("discards an in-flight older-settled page when a resync snapshot moves the cutoff so all 105 settled threads remain reachable", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    const shellSubReq = ws.findRequests("orchestration.subscribeShell")[0]!;
    const baseMs = Date.parse("2026-11-01T00:00:00.000Z");
    const makeAll = (count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const ts = new Date(baseMs + (idx + 1) * 60_000).toISOString();
        const projectId = idx % 3 === 0 ? "proj-b" : "proj-a";
        return makeThreadShell(`settled-${String(idx + 1).padStart(3, "0")}`, {
          projectId,
          settledOverride: "settled",
          settledAt: ts,
          updatedAt: ts,
        });
      });

    const queryOlder = (
      pool: ReturnType<typeof makeAll>,
      before: { readonly settledAt: string; readonly threadId?: string },
      limit: number,
      projectIds?: ReadonlyArray<string>,
    ) => {
      const eligible = pool
        .filter((row) => {
          if (projectIds && !projectIds.includes(row.projectId)) return false;
          const ts = row.settledAt!;
          if (ts < before.settledAt) return true;
          if (ts === before.settledAt && before.threadId !== undefined) {
            return row.id < before.threadId;
          }
          return false;
        })
        .toSorted((left, right) => right.settledAt!.localeCompare(left.settledAt!));
      return eligible.slice(0, limit);
    };

    const countOlder = (pool: ReturnType<typeof makeAll>, before: string) => {
      const counts = new Map<string, number>();
      for (const row of pool) {
        if (row.settledAt! < before) {
          counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
        }
      }
      return Array.from(counts, ([projectId, count]) => ({ projectId, count }));
    };

    const all105 = makeAll(105);
    const initial75 = all105.slice(0, 75);
    const snap1Recent = initial75.slice(50);
    const cut1 = snap1Recent[0]!.settledAt!;

    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 100,
            projects: [],
            threads: snap1Recent,
            archivedThreads: [],
            olderSettled: {
              before: cut1,
              asOfSequence: 100,
              counts: countOlder(initial75, cut1),
            },
          },
        },
      ],
    });

    // 1. Page 25 older rows in Project A.
    const loadA = store.getState().loadOlderSettledThreads(["proj-a"], 25);
    const reqA = ws.findRequests("orchestration.getOlderSettledThreads")[0]!;
    const pageA = queryOlder(initial75, { settledAt: cut1 }, 25, ["proj-a"]);
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA.id,
      exit: { _tag: "Success", value: { snapshotSequence: 101, threads: pageA, counts: [] } },
    });
    await loadA;

    // 2. Start an All-projects page BEFORE the resync snapshot arrives, and hold its RPC response in flight.
    const staleAllLoad = store.getState().loadOlderSettledThreads(undefined, 25);
    const staleReq = ws.findRequests("orchestration.getOlderSettledThreads")[1]!;
    const stalePage = queryOlder(initial75, { settledAt: cut1 }, 25);

    // 3. While staleAllLoad is in flight, 30 more threads settle (76..105) and an authoritative snapshot shifts cutoff to cut2.
    const snap2Recent = all105.slice(80);
    const cut2 = snap2Recent[0]!.settledAt!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: shellSubReq.id,
      values: [
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 2,
            snapshotSequence: 200,
            projects: [],
            threads: snap2Recent,
            archivedThreads: [],
            olderSettled: {
              before: cut2,
              asOfSequence: 200,
              counts: countOlder(all105, cut2),
            },
          },
        },
      ],
    });
    expect(store.getState().shell.olderSettledCursor).toEqual({ settledAt: cut2 });

    // 4. Now release the stale in-flight All-projects RPC response: it MUST be ignored and leave olderSettledCursor at cut2!
    ws.receiveJson({
      _tag: "Exit",
      requestId: staleReq.id,
      exit: { _tag: "Success", value: { snapshotSequence: 102, threads: stalePage, counts: [] } },
    });
    await staleAllLoad;
    expect(store.getState().shell.olderSettledCursor).toEqual({ settledAt: cut2 });
    expect(store.getState().shell.olderSettledLoading).toBe(false);

    // 5. Exhaust All projects from the preserved cut2 cursor (4 pages: 56..80, 31..55, 6..30, 1..5).
    let nextSeq = 201;
    const loadNextAllPage = async () => {
      const p = store.getState().loadOlderSettledThreads(undefined, 25);
      const req = ws.findRequests("orchestration.getOlderSettledThreads").at(-1)!;
      const payload = req.payload as {
        readonly before: { readonly settledAt: string; readonly threadId?: string };
        readonly limit: number;
        readonly projectIds?: ReadonlyArray<string>;
      };
      const page = queryOlder(all105, payload.before, payload.limit, payload.projectIds);
      ws.receiveJson({
        _tag: "Exit",
        requestId: req.id,
        exit: {
          _tag: "Success",
          value: { snapshotSequence: nextSeq++, threads: page, counts: [] },
        },
      });
      await p;
    };
    await loadNextAllPage();
    await loadNextAllPage();
    await loadNextAllPage();
    await loadNextAllPage();

    const loadedIds = Object.keys(store.getState().shell.threadsById);
    expect(loadedIds).toHaveLength(105);
    expect(store.getState().shell.threadsById["settled-076"]).toBeDefined();
    expect(store.getState().shell.threadsById["settled-080"]).toBeDefined();
    expect(store.getState().shell.olderSettledCursor).toBeNull();

    store.getState().reset();
  });

  it("inserts dictation into the selected draft or an explicit target without sending", async () => {
    const { store, ws, storage } = await connectedStore();
    const requestId = ws.findRequests("cockpit.subscribeUiCommands")[0]!.id;
    const dictate = (text: string, targetThreadId: string | null = null, mode = "append") =>
      ws.receiveJson({
        _tag: "Chunk",
        requestId,
        values: [
          {
            type: "insertDictation",
            source: "external_dictation",
            targetThreadId,
            text,
            mode,
            receivedAt: T0,
          },
        ],
      });
    const draft = (key: string) => store.getState().draftsByThreadId[key]?.text;
    dictate("New");
    expect(draft(NEW_THREAD_DRAFT_KEY)).toBe("New");
    store.getState().selectThread("one");
    dictate("Прва\u0000\u202e");
    dictate("друга\n");
    dictate("трећа\t");
    dictate("четврта");
    expect(draft("one")).toBe("Прва друга\nтрећа\tчетврта");
    dictate("original", "two");
    dictate("new text", "two", "replace");
    expect(draft("two")).toBe("new text");
    expect(store.getState().activeThreadId).toBe("one");
    expect(store.getState().lastDictationUndo).toEqual({
      draftKey: "two",
      previousText: "original",
      insertedText: "new text",
    });
    store.getState().flushUnsavedWork();
    expect(readPersistedDrafts(storage).two?.text).toBe("new text");
    expect(store.getState().undoLastDictation("one")).toBe(false);
    expect(store.getState().undoLastDictation("two")).toBe(true);
    expect(draft("two")).toBe("original");
    expect(store.getState().undoLastDictation("two")).toBe(false);
    store.getState().flushUnsavedWork();
    expect(readPersistedDrafts(storage).two?.text).toBe("original");
    expect(ws.findRequests("orchestration.dispatchCommand")).toHaveLength(0);
    expect(ws.findRequests("orchestration.launchThread")).toHaveLength(0);
    store.getState().reset();
  });

  it("routes an untargeted final to its new-thread draft after another recording starts", async () => {
    const { store, ws } = await connectedStore();
    const requestId = ws.findRequests("cockpit.subscribeUiCommands")[0]!.id;
    const send = (command: Record<string, unknown>) =>
      ws.receiveJson({
        _tag: "Chunk",
        requestId,
        values: [{ source: "voice_control", targetThreadId: null, ...command }],
      });
    send({ type: "voiceStateChanged", captureId: "a", phase: "recording" });
    send({ type: "voiceStateChanged", captureId: "a", phase: "transcribing" });
    store.getState().selectThread("thread-2");
    send({ type: "voiceStateChanged", captureId: "b", phase: "recording" });
    const final = { type: "insertDictation", mode: "append", receivedAt: T0 };
    send({ ...final, captureId: "a", text: "First." });
    send({ ...final, captureId: "b", text: "Second." });
    expect(store.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe("First.");
    expect(store.getState().draftsByThreadId["thread-2"]?.text).toBe("Second.");
    // The flags reach the voice session, which knows no raw text for this capture.
    send({ ...final, captureId: "c", text: "Cleaned.", cleanupReplacement: true });
    expect(store.getState().draftsByThreadId["thread-2"]?.text).toBe("Second.");
    store.getState().reset();
  });

  it("prunes again when an evicted draft is written back", () => {
    const { createStore, storage } = makeStoreHarness();
    const store = createStore();
    const save = (key: string) => {
      store.getState().updateThreadDraft(key, (draft) => ({ ...draft, text: key }));
      store.getState().flushUnsavedWork();
    };
    for (let i = 0; i <= 100; i++) {
      vi.setSystemTime(i);
      save(String(i));
    }
    expect(storage.length).toBe(100);
    vi.setSystemTime(101);
    save("0");
    expect(storage.length).toBe(100);
    expect(readPersistedDrafts(storage)["0"]?.text).toBe("0");
    store.getState().reset();
  });

  it("validates CLI voice state before forwarding it", () => {
    const command = {
      type: "voiceStateChanged",
      source: "voice_control",
      phase: "recording",
      captureId: "abc",
      targetThreadId: "one",
      startedAtMs: 0,
      truncatedByCap: false,
      transport: "batch",
    };
    expect(
      validateCockpitUiCommand({ ...command, partialText: "a\u0000b", errorMessage: "a\u0000b" }),
    ).toEqual({
      ...command,
      partialText: "ab",
      errorMessage: "ab",
    });
    for (const invalid of [
      { phase: "unknown" },
      { captureId: " " },
      { captureId: "x".repeat(257) },
      { source: "external_dictation" },
      { targetThreadId: "constructor" },
      { startedAtMs: -1 },
      { startedAtMs: Infinity },
      { partialText: 42 },
      { errorMessage: true },
      { truncatedByCap: 1 },
      { transport: "dual_pass" },
    ]) {
      expect(validateCockpitUiCommand({ ...command, ...invalid })).toBeNull();
    }
  });

  it("validates CLI levels and routes them to the matching capture only", async () => {
    const level = {
      type: "voiceLevel",
      source: "voice_control",
      captureId: "abc",
      rms: 0,
      peak: 1,
    };
    expect(validateCockpitUiCommand({ ...level, extra: true })).toEqual(level);
    for (const invalid of [
      { source: "external_dictation" },
      { captureId: null },
      { captureId: " " },
      { rms: -0.1 },
      { rms: NaN },
      { rms: "0.5" },
      { peak: 1.1 },
      { peak: Infinity },
      { peak: undefined },
    ]) {
      expect(validateCockpitUiCommand({ ...level, ...invalid })).toBeNull();
    }

    const { store, ws } = await connectedStore();
    const requestId = ws.findRequests("cockpit.subscribeUiCommands")[0]!.id;
    const send = (command: Record<string, unknown>) =>
      ws.receiveJson({ _tag: "Chunk", requestId, values: [command] });
    send({
      type: "voiceStateChanged",
      source: "voice_control",
      phase: "recording",
      captureId: "abc",
      targetThreadId: null,
    });
    const session = getVoiceSnapshot();
    expect(session).toMatchObject({ remote: true, phase: "recording", captureId: "abc" });
    const state = store.getState();
    send({ ...level, captureId: "stale", rms: 0.75 });
    expect(getVoiceLevelSnapshot().next).toBe(0);
    send({ ...level, rms: 0.5 });
    const { levels, peaks, next } = getVoiceLevelSnapshot();
    expect([levels[0], peaks[0], next]).toEqual([0.5, 1, 1]);
    expect(getVoiceSnapshot()).toBe(session);
    expect(store.getState()).toBe(state);
    store.getState().reset();
  });

  it("keeps the capture of a CLI dictation", () => {
    const command = {
      type: "insertDictation",
      source: "voice_control",
      mode: "append",
      targetThreadId: null,
      text: "hello",
      receivedAt: T0,
    };
    for (const captureId of ["abc", null]) {
      expect(validateCockpitUiCommand({ ...command, captureId })).toEqual({
        ...command,
        captureId,
      });
    }
    expect(validateCockpitUiCommand(command)).toEqual(command);
    for (const flag of ["cleanupPending", "cleanupReplacement"]) {
      const flagged = { ...command, captureId: "abc", [flag]: true };
      expect(validateCockpitUiCommand(flagged)).toEqual(flagged);
      expect(validateCockpitUiCommand({ ...flagged, [flag]: "true" })).toBeNull();
    }
  });

  it("offers the cleaned version of a dictation without changing the draft", async () => {
    const { store } = await connectedStore();
    const { applyExternalDictation, updateThreadDraft } = store.getState();
    const text = () => store.getState().draftsByThreadId.one?.text;
    updateThreadDraft("one", (draft) => ({ ...draft, text: "um hi there" }));
    applyExternalDictation({
      draftKey: "one",
      text: "um hi there",
      mode: "replace",
      previousText: "there",
      insertedText: "um hi",
      cleanedDraftText: "Hi there",
    });
    expect(text()).toBe("um hi there");
    expect(store.getState().useRawDictationTranscript("one")).toBe(false);
    expect(store.getState().useCleanedDictationTranscript("two")).toBe(false);
    expect(store.getState().useCleanedDictationTranscript("one")).toBe(true);
    expect(text()).toBe("Hi there");
    expect(store.getState().useRawDictationTranscript("one")).toBe(true);
    expect(text()).toBe("um hi there");
    expect(store.getState().undoLastDictation("one")).toBe(true);
    expect(text()).toBe("there");
    expect(store.getState().useCleanedDictationTranscript("one")).toBe(false);
    store.getState().reset();
  });

  it.each([true, false])(
    "keeps live text out of saved transcript versions (cleaned: %s)",
    async (cleaned) => {
      const { store } = await connectedStore();
      const { applyExternalDictation, useRawDictationTranscript, useCleanedDictationTranscript } =
        store.getState();
      const text = () => store.getState().draftsByThreadId.one?.text;
      const visible = cleaned ? "Hi. live" : "um hi live";
      applyExternalDictation({
        draftKey: "one",
        text: visible,
        mode: "replace",
        insertedText: cleaned ? "Hi." : "um hi",
        rawText: "um hi",
        cleaned,
        rawDraftText: "um hi",
        cleanedDraftText: "Hi.",
      });
      expect(text()).toBe(visible);
      if (cleaned) expect(useRawDictationTranscript("one")).toBe(true);
      expect(useCleanedDictationTranscript("one")).toBe(true);
      expect(text()).toBe("Hi.");
      expect(useRawDictationTranscript("one")).toBe(true);
      expect(text()).toBe("um hi");
      store.getState().reset();
    },
  );

  it("reports the active thread and project once per change while connected", async () => {
    const { store, ws } = await connectedStore();
    const reported = () =>
      ws
        .findRequests("cockpit.markWindowPresence")
        .map(({ payload }) => payload as Record<string, unknown>)
        .map(({ activeThreadId, activeProjectId }) => [activeThreadId, activeProjectId]);
    expect(ws.findRequests("cockpit.subscribeUiCommands")[0]!.payload).toMatchObject({
      activeThreadId: null,
      activeProjectId: null,
    });
    store.getState().setNewThreadDraftProjectId("proj-draft");
    store.getState().setNewThreadDraftProjectId("proj-draft");
    expect(reported()).toEqual([[null, "proj-draft"]]);
    syncLaunchShell(ws, "one");
    const { projectId } = store.getState().shell.threadsById.one!;
    store.getState().selectThread("one");
    store.getState().updateThreadDraft("one", (draft) => ({ ...draft, text: "typing" }));
    expect(reported()).toEqual([
      [null, "proj-draft"],
      ["one", projectId],
    ]);
    // Focus order on the server depends on every explicit report.
    store.getState().markWindowPresence();
    expect(reported()).toHaveLength(3);
    store.getState().reset();
  });

  it("bounds untrusted dictation and clears undo on edit, submission, discard and reset", async () => {
    const { store, ws } = await connectedStore();
    const requestId = ws.findRequests("cockpit.subscribeUiCommands")[0]!.id;
    const command = {
      type: "insertDictation",
      source: "external_dictation",
      mode: "append",
      targetThreadId: "one",
      text: "hello",
      receivedAt: T0,
    };
    const dictate = (patch: Record<string, unknown> = {}) =>
      ws.receiveJson({ _tag: "Chunk", requestId, values: [{ ...command, ...patch }] });
    for (const targetThreadId of [
      "",
      " one",
      "__proto__",
      "constructor",
      "prototype",
      "x".repeat(257),
      "bad\u202e",
      undefined,
    ]) {
      dictate({ targetThreadId });
    }
    dictate({ mode: "send" });
    dictate({ source: "githobotnica" });
    dictate({ text: " \t\u202e\u0001" });
    dictate({ text: 1 });
    dictate({ cleaned: 1 });
    dictate({ rawText: false });
    dictate({ captureId: " " });
    dictate({ captureId: 1 });
    expect(store.getState().draftsByThreadId).toEqual({});
    store.getState().updateThreadDraft("one", (draft) => ({ ...draft, text: "First" }));
    dictate({ source: "voice_control", rawText: "\u0000" + "ћ".repeat(40000), cleaned: true });
    expect(store.getState().draftsByThreadId.one?.text).toBe("First hello");
    expect(store.getState().useRawDictationTranscript("two")).toBe(false);
    expect(store.getState().useRawDictationTranscript("one")).toBe(true);
    expect(store.getState().draftsByThreadId.one?.text).toBe("First " + "ћ".repeat(32768));
    expect(store.getState().useRawDictationTranscript("one")).toBe(false);
    expect(store.getState().undoLastDictation("one")).toBe(true);
    expect(store.getState().draftsByThreadId.one?.text).toBe("First");
    dictate({ text: "ћ".repeat(20000), mode: "replace" });
    expect(store.getState().draftsByThreadId.one?.text).toBe("ћ".repeat(16384));
    store.getState().updateThreadDraft("two", (draft) => ({ ...draft, text: "manual" }));
    expect(store.getState().lastDictationUndo?.draftKey).toBe("one");
    store.getState().updateThreadDraft("one", (draft) => ({ ...draft, text: "edited" }));
    expect(store.getState().undoLastDictation("one")).toBe(false);
    dictate();
    store.getState().clearSubmittedDraft("one", { text: "edited hello", attachmentIds: [] });
    expect(store.getState().lastDictationUndo).toBeNull();
    dictate();
    store.getState().clearThreadDraft("one");
    expect(store.getState().lastDictationUndo).toBeNull();
    dictate();
    store.getState().reset();
    expect(store.getState().lastDictationUndo).toBeNull();
  });

  it("handles incoming focus and insertDraft UI commands without clobbering existing drafts", async () => {
    const { store, ws } = await connectedStore();
    const uiCmdReq = ws.findRequests("cockpit.subscribeUiCommands")[0]!;

    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "focus",
          mode: "follow",
          threadId: "thread-remote",
          subagentId: null,
          childThreadId: null,
          issuedAtMs: 500,
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-remote");

    // Incoming insertDraft stores handoff without switching threads or touching draftsByThreadId.
    store
      .getState()
      .updateThreadDraft("thread-remote", () => ({ text: "keep me", attachments: [] }));
    ws.receiveJson({
      _tag: "Chunk",
      requestId: uiCmdReq.id,
      values: [
        {
          type: "insertDraft",
          source: "githobotnica",
          targetThreadId: "thread-other",
          candidateThreadIds: [],
          kind: "diff_hunk",
          title: "Patch hunk",
          content: "+hello",
          untrustedExternal: false,
          receivedAt: "2026-11-29T10:00:00.000Z",
        },
      ],
    });
    expect(store.getState().activeThreadId).toBe("thread-remote");
    expect(store.getState().draftsByThreadId["thread-remote"]?.text).toBe("keep me");
    expect(store.getState().pendingGitHobotnicaDrafts).toHaveLength(1);
    expect(store.getState().pendingGitHobotnicaDrafts[0]?.targetThreadId).toBe("thread-other");

    store.getState().reset();
  });

  it.each(["ends", "fails to fold"] as const)(
    "marks the shell unsynchronized when its stream %s",
    async (how) => {
      const { store, ws } = await connectedStore();
      const { id } = ws.findRequests("orchestration.subscribeShell")[0]!;
      syncLaunchShell(ws);
      expect(store.getState().shell.synchronized).toBe(true);
      if (how === "ends") {
        ws.receiveJson({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: null } });
      } else {
        // A frame without its payload makes the reducer throw.
        ws.receiveJson({
          _tag: "Chunk",
          requestId: id,
          values: [{ kind: "thread.updated", sequence: 11 }],
        });
      }
      expect(store.getState().shell).toMatchObject({
        synchronized: false,
        snapshotRequired: how === "fails to fold",
      });
      expect(store.getState().connectionState).toBe("connected");
    },
  );
});
