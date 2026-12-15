import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CockpitRpcClient, CockpitRpcError } from "../wire/rpcClient.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { cancelActiveVoiceCapture } from "./voiceBridge.ts";
import {
  cancelRecording,
  dismissError,
  getVoiceLevelSnapshot,
  getVoiceSnapshot,
  startRecording,
  stopRecording,
  subscribeVoiceLevels,
} from "./voiceSession.ts";

const ready = { type: "ready", captureId: "a", startedAtMs: 100, maxDurationMs: 60000 } as const;
const completed = {
  type: "completed",
  captureId: "a",
  text: "Џ",
  rawText: "Џ",
  cleaned: false,
  durationMs: 1200,
  truncatedByCap: false,
} as const;
const original = useCockpitStore.getState();

function setup() {
  const client = new CockpitRpcClient();
  const unsubscribe = vi.fn();
  const subscribe = vi.spyOn(client, "subscribe").mockReturnValue({ requestId: "1", unsubscribe });
  const runtime = { epoch: 1, client };
  const stopVoiceCapture = vi.fn().mockResolvedValue({ stopping: true });
  const cancelVoiceCapture = vi.fn().mockResolvedValue({ cancelled: true });
  useCockpitStore.setState({
    getVoiceRuntime: () => runtime,
    stopVoiceCapture,
    cancelVoiceCapture,
    activeThreadId: "thread-a",
  });
  original.updateThreadDraft("thread-a", (draft) => ({ ...draft, text: "Ћ old!" }));
  const restoreCursor = vi.fn();
  const input = {
    draftKey: "thread-a",
    projectId: "project",
    baselineText: "Ћ old!",
    selectionStart: 2,
    selectionEnd: 5,
    restoreCursor,
  };
  startRecording(input);
  const handlers = subscribe.mock.calls[0]![2];
  return {
    runtime,
    input,
    subscribe,
    handlers,
    unsubscribe,
    stopVoiceCapture,
    cancelVoiceCapture,
    restoreCursor,
  };
}

describe("voice session", () => {
  afterEach(() => {
    original.reset();
    useCockpitStore.setState(original, true);
    vi.restoreAllMocks();
  });

  it("isolates level frames and inserts into the original pane with undo after stopping", async () => {
    const { input, subscribe, handlers, unsubscribe, stopVoiceCapture, restoreCursor } = setup();
    expect(getVoiceSnapshot().phase).toBe("starting");
    startRecording({ ...input, draftKey: "thread-b" });
    expect(subscribe).toHaveBeenCalledExactlyOnceWith(
      "voice.captureSession",
      { projectId: "project" },
      expect.anything(),
    );
    handlers.onValue(ready);
    expect(getVoiceSnapshot()).toMatchObject({
      phase: "recording",
      startedAtMs: 100,
      maxDurationMs: 60000,
    });
    const initial = getVoiceSnapshot();
    const version = getVoiceLevelSnapshot().levelVersion;
    const notify = vi.fn();
    const off = subscribeVoiceLevels(notify);
    const store = useCockpitStore.getState();
    for (let i = 0; i < 65; i++) {
      handlers.onValue({ type: "level", captureId: "a", rms: i / 64, peak: 1, elapsedMs: i * 50 });
    }
    off();
    expect(notify).toHaveBeenCalledTimes(65);
    const { levels, levelVersion, next } = getVoiceLevelSnapshot();
    expect(levels).toBeInstanceOf(Float32Array);
    expect(levels).toHaveLength(64);
    expect(levels[0]).toBe(1);
    expect(next).toBe(1);
    expect(levelVersion).toBe(version + 65);
    expect(getVoiceSnapshot()).toBe(initial);
    expect(useCockpitStore.getState()).toBe(store);

    useCockpitStore.setState({ activeThreadId: "thread-b" });
    await stopRecording();
    expect(stopVoiceCapture).toHaveBeenCalledWith({ captureId: "a" });
    handlers.onValue({
      type: "transcribing",
      captureId: "a",
      durationMs: 60000,
      truncatedByCap: true,
    });
    expect(getVoiceSnapshot()).toMatchObject({ phase: "transcribing", truncatedByCap: true });
    handlers.onValue({ type: "cleaning", captureId: "a", rawText: "raw" });
    expect(getVoiceSnapshot().phase).toBe("cleaning");
    handlers.onValue(completed);
    handlers.onEnd?.();
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(restoreCursor).toHaveBeenCalledWith(3, "Ћ Џ!");
    const state = useCockpitStore.getState();
    expect(state.activeThreadId).toBe("thread-b");
    expect(state.draftsByThreadId["thread-b"]).toBeUndefined();
    expect(state.draftsByThreadId["thread-a"]?.text).toBe("Ћ Џ!");
    expect(state.lastDictationUndo).toEqual({
      draftKey: "thread-a",
      previousText: "Ћ old!",
      insertedText: "Џ",
    });
    expect(state.undoLastDictation("thread-a")).toBe(true);
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old!");
  });

  it("appends to a concurrent edit and preserves it on undo", () => {
    const { handlers } = setup();
    handlers.onValue(ready);
    original.updateThreadDraft("thread-a", (draft) => ({ ...draft, text: "edited" }));
    handlers.onValue(completed);
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("edited Џ");
    original.undoLastDictation("thread-a");
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("edited");
  });

  it("interrupts a pending start and ignores late events from an earlier capture", () => {
    const { handlers, unsubscribe, cancelVoiceCapture, input, subscribe } = setup();
    expect(cancelActiveVoiceCapture()).toBe(true);
    expect(cancelActiveVoiceCapture()).toBe(false);
    expect(cancelVoiceCapture).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
    startRecording(input);
    handlers.onValue(completed);
    expect(getVoiceSnapshot().phase).toBe("starting");
    const latest = subscribe.mock.calls[1]![2];
    latest.onValue(ready);
    cancelRecording();
    expect(cancelVoiceCapture).toHaveBeenCalledWith({ captureId: "a" });
    latest.onValue(completed);
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(useCockpitStore.getState().lastDictationUndo).toBeNull();
  });

  it("does not let a rejected stop from a cancelled session abort its replacement", async () => {
    const { handlers, stopVoiceCapture, input, subscribe } = setup();
    handlers.onValue(ready);
    const pending = Promise.withResolvers<{ stopping: boolean }>();
    stopVoiceCapture.mockReturnValueOnce(pending.promise);
    const stopped = stopRecording();
    cancelRecording();
    startRecording(input);
    subscribe.mock.calls[1]![2].onValue({ ...ready, captureId: "next" });
    pending.reject(new Error("old connection"));
    await stopped;
    expect(getVoiceSnapshot()).toMatchObject({ phase: "recording", captureId: "next" });
  });

  it.each(["epoch", "reset", "cancelled"])("discards a stale completion after %s", (reason) => {
    const { handlers, runtime, unsubscribe, restoreCursor } = setup();
    handlers.onValue(ready);
    if (reason === "epoch") runtime.epoch++;
    if (reason === "reset") {
      original.reset();
      expect(unsubscribe).toHaveBeenCalledOnce();
    }
    if (reason === "cancelled") handlers.onValue({ type: "cancelled", captureId: "a" });
    handlers.onValue(completed);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(restoreCursor).not.toHaveBeenCalled();
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(useCockpitStore.getState().lastDictationUndo).toBeNull();
  });

  it.each(["stream_error", "stream_ended", "invalid_device", "stop_failed"])(
    "cleans up after %s",
    async (code) => {
      const { handlers, unsubscribe, stopVoiceCapture } = setup();
      handlers.onValue(ready);
      if (code === "stream_error")
        handlers.onError?.(new CockpitRpcError({ kind: "disconnected", message: "gone" }));
      if (code === "stream_ended") handlers.onEnd?.();
      if (code === "invalid_device")
        handlers.onValue({ type: "error", captureId: "a", code, message: "missing" });
      if (code === "stop_failed") {
        stopVoiceCapture.mockRejectedValueOnce(new Error("failed"));
        await stopRecording();
      }
      expect(getVoiceSnapshot()).toMatchObject({ phase: "error", errorCode: code });
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(useCockpitStore.getState().voiceBusyDraftKey).toBeNull();
      dismissError();
      expect(getVoiceSnapshot().phase).toBe("idle");
    },
  );

  it("reports a disconnected socket without starting a capture", () => {
    startRecording({
      draftKey: "a",
      projectId: null,
      baselineText: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(getVoiceSnapshot()).toMatchObject({ phase: "error", errorCode: "disconnected" });
  });
});
