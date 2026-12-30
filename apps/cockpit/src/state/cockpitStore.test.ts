import type { WireChatAttachment, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { readCockpitLeakCountsForTest } from "../testUtils/cockpitLeakGuard.ts";
import { makeStoreProvider, makeStoreHarness } from "../testUtils/cockpitStoreHarness.ts";
import { makeMemoryStorage } from "../testUtils/cockpitDataFixtures.ts";
import { readPersistedDrafts } from "./localPersistence.ts";

describe("cockpitStore integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches commands idempotently across reconnect, clears submitted draft without clobbering concurrent edits, and wires auxiliary RPC actions", async () => {
    const storage = makeMemoryStorage();
    const setItemSpy = vi.spyOn(storage, "setItem");
    const { createStore, initialize, sockets } = makeStoreHarness({
      storage,
    });
    const store = createStore();

    await initialize(store);

    // Seed draft with Claude ultrathink enabled and two attachments; typing is debounced.
    store.getState().updateThreadDraft("thread-1", () => ({
      text: "Think deeply",
      attachments: [
        {
          type: "file",
          id: "att-submitted",
          name: "a.txt",
          mimeType: "text/plain",
          sizeBytes: 10,
        },
      ],
      ultrathink: true,
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "ultrathink" }],
      },
    }));
    expect(setItemSpy).not.toHaveBeenCalled();

    const dispatchPromise = store.getState().dispatchCommand({
      type: "message.dispatch",
      commandId: "cmd-msg-77",
      createdBy: "user",
      creationSource: "web",
      threadId: "thread-1",
      messageId: "msg-77",
      text: "Think deeply",
      attachments: [],
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "ultrathink" }],
      },
      dispatchMode: { type: "start_immediately" },
    });

    // Drop socket mid-dispatch -> checkSession returns true -> reconnect -> exact same commandId retried!
    sockets[0]!.dropConnection();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    const ws2 = sockets[1]!;
    ws2.open();
    await Promise.resolve();
    await Promise.resolve();

    const retried = ws2.findRequests("orchestration.dispatchCommand")[0]!;
    expect(retried.payload.commandId).toBe("cmd-msg-77");
    ws2.receiveJson({
      _tag: "Exit",
      requestId: retried.id,
      exit: { _tag: "Success", value: { sequence: 12 } },
    });
    await expect(dispatchPromise).resolves.toEqual({ sequence: 12 });

    // dispatchCommand does NOT blindly wipe the draft; Composer calls clearSubmittedDraft atomically.
    expect(store.getState().draftsByThreadId["thread-1"]?.text).toBe("Think deeply");

    // Simulate user typing a follow-up + uploading a new attachment before clearSubmittedDraft runs.
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    store.getState().updateThreadDraft("thread-1", (current) => ({
      ...current,
      text: "Follow-up typed while sending",
      attachments: [
        ...current.attachments,
        {
          type: "file",
          id: "att-new",
          name: "b.txt",
          mimeType: "text/plain",
          sizeBytes: 20,
        },
      ],
    }));
    // updateThreadDraft is debounced so localStorage.setItem is not called synchronously.
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    store.getState().clearSubmittedDraft("thread-1", {
      text: "Think deeply",
      attachmentIds: ["att-submitted"],
      nextModelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
    });
    const afterClear = store.getState().draftsByThreadId["thread-1"]!;
    expect(afterClear.text).toBe("Follow-up typed while sending");
    expect(afterClear.attachments.map((a) => a.id)).toEqual(["att-new"]);
    expect(afterClear.ultrathink).toBe(false);
    expect(afterClear.modelSelection?.options).toEqual([]);
    // clearSubmittedDraft flushes persistence immediately.
    expect(setItemSpy).toHaveBeenCalledTimes(2);

    // When text matches submitted text, clearSubmittedDraft clears it cleanly.
    store.getState().clearSubmittedDraft("thread-1", {
      text: "Follow-up typed while sending",
      attachmentIds: ["att-new"],
    });
    expect(store.getState().draftsByThreadId["thread-1"]).toBeUndefined();
    expect(readPersistedDrafts(storage)["thread-1"]).toBeUndefined();

    // Auxiliary unary RPC actions dispatch exact RPC tags.
    const forceStopPromise = store.getState().forceStopThread("thread-1");
    const forceStopReq = ws2.findRequests("orchestration.forceStopThread")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: forceStopReq.id,
      exit: { _tag: "Success", value: { outcome: "killed", sharedWithThreadIds: [] } },
    });
    await expect(forceStopPromise).resolves.toEqual({
      outcome: "killed",
      sharedWithThreadIds: [],
    });

    const scratchPromise = store.getState().ensureScratchProject();
    const scratchReq = ws2.findRequests("projects.ensureScratch")[0]!;
    ws2.receiveJson({
      _tag: "Exit",
      requestId: scratchReq.id,
      exit: { _tag: "Success", value: { projectId: "scratch-1" } },
    });
    await expect(scratchPromise).resolves.toEqual({ projectId: "scratch-1" });

    store.getState().reset();
  });

  it("closes Compare on requestFocusNeedsYou, tracks consumable focus/modelPicker nonces, ref-counts streams, guards stale provider auth replies, serializes concurrent favorites, and guards cancelled draft uploads", async () => {
    const { createStore, initialize } = makeStoreHarness();
    const store = createStore();

    const ws = await initialize(store);

    // 1. Consumable focusNeedsYou + Compare close + selectThread expiration + modelPickerOpenNonce.
    store.getState().selectThread("thread-a");
    store.getState().setCompareOpen(true);
    store.getState().requestFocusNeedsYou({ childKey: "child-1", requestId: "req-1" });
    expect(store.getState().compareOpen).toBe(false);
    expect(store.getState().focusNeedsYouNonce).toBe(1);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(0);

    // Consuming nonce advances consumedFocusNeedsYouNonce monotonically.
    store.getState().consumeFocusNeedsYou(1);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(1);
    store.getState().consumeFocusNeedsYou(0);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(1);

    // Unconsumed focus request expires when manually switching threads, while Alt+U (selectThread -> requestFocusNeedsYou) stays fresh.
    store.getState().requestFocusNeedsYou({ childKey: "child-2", requestId: "req-2" });
    expect(store.getState().focusNeedsYouNonce).toBe(2);
    store.getState().selectThread("thread-b");
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(2);
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 0,
      childKey: null,
      requestId: null,
    });
    store.getState().requestFocusNeedsYou();
    expect(store.getState().focusNeedsYouNonce).toBe(3);
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(2);

    store.getState().clearFocusNeedsYou();
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(3);
    expect(store.getState().focusNeedsYouTarget).toEqual({
      nonce: 0,
      childKey: null,
      requestId: null,
    });

    store.getState().consumeModelPickerOpenNonce(4);
    expect(store.getState().consumedModelPickerOpenNonce).toBe(4);
    store.getState().consumeModelPickerOpenNonce(2);
    expect(store.getState().consumedModelPickerOpenNonce).toBe(4);

    // 2. Ref-counting for subscribeProjectClones and subscribeProviderAuth + startProviderAuth no-leak guard.
    store.getState().subscribeProjectClones();
    store.getState().subscribeProjectClones();
    const cloneSubReqs = ws.findRequests("subscribeProjectClones");
    expect(cloneSubReqs).toHaveLength(1);
    store.getState().unsubscribeProjectClones();
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === cloneSubReqs[0]!.id),
    ).toBe(false);
    store.getState().unsubscribeProjectClones();
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === cloneSubReqs[0]!.id),
    ).toBe(true);

    store.getState().subscribeProviderAuth("antigravity");
    store.getState().subscribeProviderAuth("antigravity");
    const agSubReqs = ws.findRequests("provider.auth.subscribe");
    expect(agSubReqs).toHaveLength(1);
    store.getState().unsubscribeProviderAuth("antigravity");
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === agSubReqs[0]!.id),
    ).toBe(false);

    // Start provider auth while subscribed, then unsubscribe BEFORE unary reply resolves -> MUST NOT leak a new stream!
    const leakStartPromise = store.getState().startProviderAuth({ instanceId: "antigravity" });
    const leakStartReq = ws.findRequests("provider.auth.start")[0]!;
    store.getState().unsubscribeProviderAuth("antigravity");
    expect(
      ws.sentFrames.some((f) => f._tag === "Interrupt" && f.requestId === agSubReqs[0]!.id),
    ).toBe(true);
    ws.receiveJson({
      _tag: "Exit",
      requestId: leakStartReq.id,
      exit: {
        _tag: "Success",
        value: {
          instanceId: "antigravity",
          phase: "waiting",
          flowId: "flow-leak",
          authorizationUrl: "https://example.test/ag",
          expiresAt: null,
          message: "Sign in",
        },
      },
    });
    await leakStartPromise;
    expect(ws.findRequests("provider.auth.subscribe")).toHaveLength(1);

    // 3. Stale unary provider.auth reply must NEVER overwrite a newer stream frame.
    store.getState().subscribeProviderAuth("antigravity");
    const agSub2 = ws.findRequests("provider.auth.subscribe")[1]!;
    const staleUnaryPromise = store.getState().startProviderAuth({ instanceId: "antigravity" });
    const staleUnaryReq = ws.findRequests("provider.auth.start")[1]!;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: agSub2.id,
      values: [
        {
          instanceId: "antigravity",
          phase: "succeeded",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          message: "Signed in",
        },
      ],
    });
    expect(store.getState().providerAuthByInstanceId["antigravity"]?.phase).toBe("succeeded");
    ws.receiveJson({
      _tag: "Exit",
      requestId: staleUnaryReq.id,
      exit: {
        _tag: "Success",
        value: {
          instanceId: "antigravity",
          phase: "waiting",
          flowId: "flow-stale",
          authorizationUrl: "https://example.test/stale",
          expiresAt: null,
          message: "Old waiting state",
        },
      },
    });
    await staleUnaryPromise;
    expect(store.getState().providerAuthByInstanceId["antigravity"]?.phase).toBe("succeeded");

    // 4. toggleModelFavorite concurrency: different keys preserve each other's optimistic updates; double failure on same key reverts cleanly.
    const cfgReq = ws.findRequests("subscribeServerConfig")[0]!;
    const baseSettings = {
      defaultRuntimeMode: "auto",
      favorites: [],
    } as unknown as WireServerSettings;
    ws.receiveJson({
      _tag: "Chunk",
      requestId: cfgReq.id,
      values: [
        {
          version: 1,
          type: "snapshot",
          config: {
            environment: {
              environmentId: "env-local",
              label: "Local",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.1.0",
              capabilities: {},
            },
            auth: {
              policy: "loopback-browser",
              bootstrapMethods: ["one-time-token"],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "hobotnica_session_13873",
            },
            cwd: "/repo",
            settingsPath: "/repo/settings.json",
            providers: [
              makeStoreProvider("codex", "codex"),
              makeStoreProvider("claudeAgent", "claudeAgent"),
            ],
            availableEditors: ["vscode"],
            observability: {
              logsDirectoryPath: "/tmp",
              localTracingEnabled: true,
              otlpTracesEnabled: false,
              otlpMetricsEnabled: false,
              otlpLogsEnabled: false,
            },
            settings: baseSettings,
          },
        },
      ],
    });

    const favA = store.getState().toggleModelFavorite("codex", "m-a", true);
    const favB = store.getState().toggleModelFavorite("claudeAgent", "m-b", true);
    expect(store.getState().settings?.favorites).toEqual([
      { provider: "codex", model: "m-a" },
      { provider: "claudeAgent", model: "m-b" },
    ]);
    const [reqA, reqB] = ws.findRequests("server.updateSettings");
    // A resolves before B reaches server -> B's optimistic favorite MUST survive!
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqA!.id,
      exit: {
        _tag: "Success",
        value: { ...baseSettings, favorites: [{ provider: "codex", model: "m-a" }] },
      },
    });
    await favA;
    expect(store.getState().settings?.favorites).toEqual([
      { provider: "codex", model: "m-a" },
      { provider: "claudeAgent", model: "m-b" },
    ]);
    // B fails -> only B rolls back while A stays!
    ws.receiveJson({
      _tag: "Exit",
      requestId: reqB!.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "B failed" } }],
      },
    });
    await expect(favB).rejects.toThrow("B failed");
    expect(store.getState().settings?.favorites).toEqual([{ provider: "codex", model: "m-a" }]);

    // Double toggle on SAME key (`true` then `false`) where BOTH fail -> serialized and reverts to original baseline (`false`), never stuck `true`!
    const sameFirst = store.getState().toggleModelFavorite("claudeAgent", "m-c", true);
    const sameSecond = store.getState().toggleModelFavorite("claudeAgent", "m-c", false);
    // Only the first request is in flight until it settles.
    const sameReqsBefore = ws.findRequests("server.updateSettings").slice(2);
    expect(sameReqsBefore).toHaveLength(1);
    ws.receiveJson({
      _tag: "Exit",
      requestId: sameReqsBefore[0]!.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "First failed" } }],
      },
    });
    await expect(sameFirst).rejects.toThrow("First failed");
    await Promise.resolve();
    const sameReqSecond = ws.findRequests("server.updateSettings").slice(3)[0]!;
    expect(sameReqSecond).toBeDefined();
    ws.receiveJson({
      _tag: "Exit",
      requestId: sameReqSecond.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Second failed" } }],
      },
    });
    await expect(sameSecond).rejects.toThrow("Second failed");
    expect(store.getState().settings?.favorites).toEqual([{ provider: "codex", model: "m-a" }]);

    // 5. Cancelling a pending draft upload drops late resolution cleanly without appending to draft.
    let resolveLateUpload: ((att: WireChatAttachment) => void) | null = null;
    store.setState({
      uploadAttachment: vi.fn(
        () =>
          new Promise<WireChatAttachment>((resolve) => {
            resolveLateUpload = resolve;
          }),
      ),
    });
    const file = new File(["bytes"], "cancel-me.png", { type: "image/png" });
    store.getState().startDraftImageUploads("thread-cancel", "thread-cancel", [file]);
    const pendingList = store.getState().pendingUploadsByDraftKey["thread-cancel"] ?? [];
    expect(pendingList).toHaveLength(1);
    store.getState().removeDraftImageUpload("thread-cancel", pendingList[0]!.id);
    expect(store.getState().pendingUploadsByDraftKey["thread-cancel"]).toBeUndefined();
    resolveLateUpload!({
      type: "image",
      id: "att-cancelled",
      name: "cancel-me.png",
      mimeType: "image/png",
      sizeBytes: 5,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().draftsByThreadId["thread-cancel"]?.attachments ?? []).toEqual([]);

    // 6. reset() clears consumed nonces and pendingUploadsByDraftKey.
    store.getState().startDraftImageUploads("thread-reset", "thread-reset", [file]);
    store.getState().reset();
    expect(store.getState().consumedFocusNeedsYouNonce).toBe(0);
    expect(store.getState().consumedModelPickerOpenNonce).toBe(0);
    expect(store.getState().pendingUploadsByDraftKey).toEqual({});
  });
});

describe("cockpitStoreHarness automatic cleanup", () => {
  const baselinePagehide = { count: 0 };

  it("records initial pagehide baseline before sequential standalone stores", () => {
    baselinePagehide.count = readCockpitLeakCountsForTest().pagehide;
    expect(baselinePagehide.count).toBe(0);
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "releases pagehide listener automatically without manual reset (#%i)",
    () => {
      expect(readCockpitLeakCountsForTest().pagehide).toBe(baselinePagehide.count);
      const { createStore } = makeStoreHarness();
      createStore();
      expect(readCockpitLeakCountsForTest().pagehide).toBe(baselinePagehide.count + 1);
    },
  );

  it("leaves zero pagehide listener growth after six sequential standalone stores", () => {
    expect(readCockpitLeakCountsForTest().pagehide).toBe(baselinePagehide.count);
  });
});
