import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { CockpitRpcClient, CockpitRpcError } from "../wire/rpcClient.ts";
import { beginDraftSubmission, endDraftSubmission } from "./boardFeedbackContext.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import {
  cancelActiveVoiceCapture,
  deliverRemoteDictation,
  handleVoiceHotkeyKeyDown,
  handleVoiceHotkeyKeyUp,
  handleVoiceWindowBlur,
  getVoiceLiveSpan,
  notifyRemoteVoiceLevel,
  notifyRemoteVoiceState,
  notifyVoiceDisconnect,
  notifyVoiceRuntimeReset,
  registerVoicePaneTarget,
  remoteVoiceDraftKey,
  setVoiceShortcutRecorderActive,
} from "./voiceBridge.ts";
import {
  cancelRecording,
  clearQueuedSubmit,
  queueSubmitAfterVoice,
  skipCleanup,
  dismissNotice,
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

function pressHotkeyEvent(event: KeyboardEvent) {
  const { settings, activeThreadId } = useCockpitStore.getState();
  return handleVoiceHotkeyKeyDown(event, settings, activeThreadId);
}

const draft = (key = "thread-a") => useCockpitStore.getState().draftsByThreadId[key]?.text;
const remote = {
  type: "voiceStateChanged",
  source: "voice_control",
  phase: "recording",
  targetThreadId: null,
  captureId: "r1",
  startedAtMs: 250,
} as const;

/** Stubs animation frames; the returned function runs the frames queued so far. */
function stubFrames() {
  let nextId = 1;
  const frames = new Map<number, () => void>();
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    frames.set(nextId, run);
    return nextId++;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return () => {
    const due = [...frames.values()];
    frames.clear();
    for (const run of due) run();
  };
}

/** A mounted composer field that commits the store draft like the controlled textarea. */
function mountField(draftKey: string) {
  const field = document.createElement("textarea");
  field.dataset.draftKey = draftKey;
  document.body.append(field);
  const commit = () => {
    const text = draft(draftKey) ?? "";
    if (field.value !== text) field.value = text;
  };
  commit();
  const unsubscribe = useCockpitStore.subscribe(commit);
  const unregister = registerVoicePaneTarget(draftKey, {
    projectId: null,
    getTextarea: () => field,
  });
  onTestFinished(() => {
    unregister();
    unsubscribe();
    field.remove();
  });
  return field;
}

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
  const input = {
    draftKey: "thread-a",
    projectId: "project",
    baselineText: "Ћ old!",
    selectionStart: 2,
    selectionEnd: 5,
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
  };
}

describe("voice session", () => {
  beforeEach(() => {
    // Partials apply synchronously without animation frames.
    vi.stubGlobal("requestAnimationFrame", undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    original.reset();
    useCockpitStore.setState(original, true);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("isolates level frames and inserts into the original pane with undo after stopping", async () => {
    const { input, subscribe, handlers, unsubscribe, stopVoiceCapture } = setup();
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
      handlers.onValue({
        type: "level",
        captureId: "a",
        rms: i / 64,
        peak: i === 64 ? 1 : 0.5,
        elapsedMs: i * 50,
      });
    }
    off();
    expect(notify).toHaveBeenCalledTimes(65);
    const { levels, peaks, levelVersion, next } = getVoiceLevelSnapshot();
    expect(levels).toBeInstanceOf(Float32Array);
    expect(levels).toHaveLength(64);
    expect(levels[0]).toBe(1);
    expect([peaks[0], peaks[1], peaks.length]).toEqual([1, 0.5, 64]);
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

  it("streams live partial text directly into the composer, preserves pre-dictation undo and raw fallback", () => {
    const { handlers } = setup();
    handlers.onValue(ready);
    handlers.onValue({ type: "partial", captureId: "a", text: "live" });
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ live!");
    handlers.onValue({ type: "partial", captureId: "a", text: "live words" });
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ live words!");
    handlers.onValue({
      ...completed,
      text: "Live words.",
      rawText: "live words",
      cleaned: true,
    });
    const state = useCockpitStore.getState();
    expect(state.draftsByThreadId["thread-a"]?.text).toBe("Ћ Live words!");
    expect(state.lastDictationUndo).toMatchObject({
      draftKey: "thread-a",
      previousText: "Ћ old!",
      cleaned: true,
      rawDraftText: "Ћ live words!",
    });
    expect(state.useRawDictationTranscript("thread-a")).toBe(true);
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ live words!");
    expect(useCockpitStore.getState().undoLastDictation("thread-a")).toBe(true);
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old!");
  });

  it("reverts unedited live text on cancel but keeps it with Undo on error", () => {
    const { handlers, input, subscribe } = setup();
    handlers.onValue(ready);
    handlers.onValue({ type: "partial", captureId: "a", text: "temporary" });
    expect(draft()).toBe("Ћ temporary!");
    cancelRecording();
    expect(draft()).toBe("Ћ old!");
    expect(useCockpitStore.getState().lastDictationUndo).toBeNull();

    startRecording(input);
    const second = subscribe.mock.calls[1]![2];
    second.onValue(ready);
    second.onValue({ type: "partial", captureId: "a", text: "partial" });
    original.updateThreadDraft("thread-a", (current) => ({
      ...current,
      text: current.text + " typed",
    }));
    second.onValue({ type: "error", captureId: "a", code: "network_error", message: "lost" });
    expect(getVoiceSnapshot().phase).toBe("error");
    expect(draft()).toBe("Ћ partial! typed");
    expect(useCockpitStore.getState().lastDictationUndo).toMatchObject({ insertedText: "partial" });
    expect(original.undoLastDictation("thread-a")).toBe(true);
    expect(draft()).toBe("Ћ old! typed");
  });

  it("keeps the Undo of an earlier dictation while a new one streams", () => {
    const { handlers, input, subscribe } = setup();
    handlers.onValue(ready);
    handlers.onValue(completed);
    const undo = useCockpitStore.getState().lastDictationUndo;
    startRecording({ ...input, baselineText: "Ћ Џ!", selectionStart: 3, selectionEnd: 3 });
    const second = subscribe.mock.calls[1]![2];
    second.onValue({ ...ready, captureId: "b" });
    second.onValue({ type: "partial", captureId: "b", text: "live" });
    expect(draft()).toBe("Ћ Џ live!");
    expect(useCockpitStore.getState().lastDictationUndo).toBe(undo);
    cancelRecording();
    expect(original.undoLastDictation("thread-a")).toBe(true);
    expect(draft()).toBe("Ћ old!");
  });

  it("writes only the latest partial per frame and flushes it on error", () => {
    const runFrames = stubFrames();
    const { handlers, input, subscribe } = setup();
    handlers.onValue(ready);
    const writes = vi.fn();
    onTestFinished(
      useCockpitStore.subscribe((state, previous) => {
        if (state.draftsByThreadId !== previous.draftsByThreadId) writes();
      }),
    );
    handlers.onValue({ type: "partial", captureId: "a", text: "one" });
    handlers.onValue({ type: "partial", captureId: "a", text: "one two" });
    expect(draft()).toBe("Ћ old!");
    runFrames();
    expect(draft()).toBe("Ћ one two!");
    expect(writes).toHaveBeenCalledOnce();
    handlers.onValue({ type: "partial", captureId: "a", text: "one two three" });
    handlers.onValue({ type: "error", captureId: "a", code: "network_error", message: "lost" });
    expect(draft()).toBe("Ћ one two three!");

    dismissNotice();
    startRecording({ ...input, baselineText: draft()!, selectionStart: 0, selectionEnd: 0 });
    const second = subscribe.mock.calls[1]![2];
    second.onValue({ ...ready, captureId: "b" });
    second.onValue({ type: "partial", captureId: "b", text: "late" });
    cancelRecording();
    runFrames();
    expect(draft()).toBe("Ћ one two three!");
  });

  it("follows the live words with the caret until the user moves it", () => {
    const runFrames = stubFrames();
    const { handlers } = setup();
    const field = mountField("thread-a");
    field.focus();
    handlers.onValue(ready);
    const partial = (text: string) => {
      handlers.onValue({ type: "partial", captureId: "a", text });
      runFrames();
      runFrames();
    };
    partial("one");
    expect([field.value, field.selectionStart]).toEqual(["Ћ one!", 5]);
    partial("one two");
    expect(field.selectionStart).toBe(9);
    field.setSelectionRange(1, 1);
    partial("one two three");
    expect([field.selectionStart, field.selectionEnd]).toEqual([1, 1]);
    field.setSelectionRange(field.value.length, field.value.length);
    partial("one two three four");
    expect(field.selectionStart).toBe(field.value.length);

    field.dataset.composing = "true";
    partial("one two three four five");
    expect(field.value).toBe("Ћ one two three four!");
    delete field.dataset.composing;
    handlers.onValue({ ...completed, text: "One two three four five" });
    runFrames();
    expect(field.value).toBe("Ћ One two three four five!");
    expect(field.selectionStart).toBe(field.value.length);
  });

  it("leaves the caret alone when a final lands during IME composition", () => {
    const runFrames = stubFrames();
    const { handlers } = setup();
    const field = mountField("thread-a");
    field.focus();
    handlers.onValue(ready);
    field.dataset.composing = "true";
    const select = vi.spyOn(field, "setSelectionRange");
    handlers.onValue(completed);
    delete field.dataset.composing;
    runFrames();
    expect(draft()).toBe("Ћ Џ!");
    expect(select).not.toHaveBeenCalled();
  });

  it("restores the caret in the pane that shows the draft now", () => {
    const runFrames = stubFrames();
    const { handlers } = setup();
    const before = mountField("thread-a");
    handlers.onValue(ready);
    const after = mountField("thread-a");
    after.focus();
    handlers.onValue(completed);
    runFrames();
    expect(after.selectionStart).toBe(3);
    expect(document.activeElement).toBe(after);
    expect(before.isConnected).toBe(true);
  });

  it("disarms a queued send on the first cancel and discards the capture on the second", () => {
    const { handlers, cancelVoiceCapture } = setup();
    handlers.onValue(ready);
    queueSubmitAfterVoice("thread-a", "send", vi.fn());
    expect(cancelActiveVoiceCapture()).toBe(true);
    expect(getVoiceSnapshot()).toMatchObject({ phase: "recording", queuedSubmitIntent: null });
    expect(cancelVoiceCapture).not.toHaveBeenCalled();
    expect(cancelActiveVoiceCapture()).toBe(true);
    expect(cancelVoiceCapture).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
    expect(getVoiceSnapshot().phase).toBe("idle");
  });

  it("allows another stop when the server was not recording", async () => {
    const { handlers, stopVoiceCapture } = setup();
    handlers.onValue(ready);
    stopVoiceCapture.mockResolvedValueOnce({ stopping: false });
    await stopRecording();
    expect(getVoiceSnapshot().phase).toBe("recording");
    await stopRecording();
    await stopRecording();
    expect(stopVoiceCapture).toHaveBeenCalledTimes(2);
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
    const { handlers, runtime, unsubscribe } = setup();
    handlers.onValue(ready);
    if (reason === "epoch") runtime.epoch++;
    if (reason === "reset") {
      original.reset();
      expect(unsubscribe).toHaveBeenCalledOnce();
    }
    if (reason === "cancelled") handlers.onValue({ type: "cancelled", captureId: "a" });
    handlers.onValue(completed);
    expect(unsubscribe).toHaveBeenCalledOnce();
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
      dismissNotice();
      expect(getVoiceSnapshot().phase).toBe("idle");
    },
  );

  it.each([
    ["auto", 299, false],
    ["auto", 300, true],
    ["hold", 1, true],
    ["toggle", 500, false],
    ["auto", "blur", true],
    ["hold", "blur", true],
    ["toggle", "blur", false],
  ] as const)("handles %s release at %s before ready", (shortcutMode, delay, stops) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1000);
    const { input, subscribe, stopVoiceCapture } = setup();
    cancelRecording();
    const shortcut = {
      code: "F13",
      key: "F13",
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };
    useCockpitStore.setState({
      settings: {
        voice: {
          enabled: true,
          shortcut,
          shortcutMode,
          cleanup: { enabled: true, consentedAt: "2026-09-01T00:00:00Z" },
        },
      } as WireServerSettings,
    });
    const field = document.createElement("textarea");
    field.dataset.draftKey = input.draftKey;
    field.value = "а".repeat(5000);
    field.setSelectionRange(1, 1);
    const unregister = registerVoicePaneTarget(input.draftKey, {
      projectId: input.projectId,
      getTextarea: () => field,
    });
    const event = new KeyboardEvent("keydown", shortcut);
    try {
      setVoiceShortcutRecorderActive(true);
      expect(pressHotkeyEvent(event)).toBe(false);
      setVoiceShortcutRecorderActive(false);
      for (const patch of [
        { altKey: true },
        { code: "F14" },
        { repeat: true },
        { isComposing: true },
      ]) {
        expect(pressHotkeyEvent(new KeyboardEvent("keydown", { ...shortcut, ...patch }))).toBe(
          false,
        );
      }
      expect(pressHotkeyEvent(event)).toBe(true);
      expect(subscribe.mock.calls[1]![1]).toEqual({
        projectId: "project",
        draftContext: "а".repeat(4096),
      });
      if (delay === "blur") handleVoiceWindowBlur();
      else {
        vi.setSystemTime(1000 + delay);
        handleVoiceHotkeyKeyUp(event);
      }
      expect(stopVoiceCapture).not.toHaveBeenCalled();
      subscribe.mock.calls[1]![2].onValue(ready);
      if (!stops) {
        expect(stopVoiceCapture).not.toHaveBeenCalled();
        pressHotkeyEvent(event);
      }
      expect(stopVoiceCapture).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
    } finally {
      setVoiceShortcutRecorderActive(false);
      unregister();
    }
  });

  it("keeps remote state out of the WS stream and pins a global recording to its original draft", async () => {
    const { handlers, stopVoiceCapture, cancelVoiceCapture } = setup();
    const state = {
      type: "voiceStateChanged",
      source: "voice_control",
      phase: "recording",
      targetThreadId: null,
      captureId: "a",
      startedAtMs: 100,
    } as const;
    handlers.onValue(ready);
    notifyRemoteVoiceState(state, useCockpitStore.getState().activeThreadId);
    notifyRemoteVoiceState(
      { ...state, phase: "idle", captureId: null },
      useCockpitStore.getState().activeThreadId,
    );
    expect(getVoiceSnapshot()).toMatchObject({ remote: false, phase: "recording" });
    handlers.onValue({ type: "cancelled", captureId: "a" });
    notifyRemoteVoiceState(state, useCockpitStore.getState().activeThreadId);
    expect(getVoiceSnapshot()).toMatchObject({
      remote: true,
      ownerDraftKey: "thread-a",
      localStartedAtMs: 100,
    });
    useCockpitStore.setState({ activeThreadId: "thread-b" });
    const submit = vi.fn();
    queueSubmitAfterVoice("thread-a", "queue", submit);
    expect(stopVoiceCapture).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
    notifyRemoteVoiceState(
      { ...state, phase: "transcribing", truncatedByCap: true },
      useCockpitStore.getState().activeThreadId,
    );
    notifyRemoteVoiceState(
      { ...state, phase: "cleaning" },
      useCockpitStore.getState().activeThreadId,
    );
    expect(getVoiceSnapshot()).toMatchObject({ ownerDraftKey: "thread-a", truncatedByCap: true });
    const skipVoiceCleanup = vi.fn().mockResolvedValue({ skipped: true });
    useCockpitStore.setState({ skipVoiceCleanup });
    await skipCleanup();
    expect(skipVoiceCleanup).toHaveBeenCalledWith({ captureId: "a" });
    deliverRemoteDictation("thread-a", { text: "text", mode: "append" });
    notifyRemoteVoiceState(
      { ...state, phase: "idle", captureId: null },
      useCockpitStore.getState().activeThreadId,
    );
    await Promise.resolve();
    expect(submit).toHaveBeenCalledExactlyOnceWith("queue");
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old! text");
    notifyRemoteVoiceState({ ...state, captureId: "b" }, useCockpitStore.getState().activeThreadId);
    expect(cancelActiveVoiceCapture()).toBe(true);
    expect(cancelVoiceCapture).toHaveBeenCalledExactlyOnceWith({ captureId: "b" });
    expect(getVoiceSnapshot().phase).toBe("idle");
  });

  it("streams remote CLI partial text into the composer, finalizes cleanly, and reverts on cancel only", async () => {
    const { handlers } = setup();
    handlers.onValue({ type: "cancelled", captureId: "a" });
    const base = {
      type: "voiceStateChanged",
      source: "voice_control",
      phase: "recording",
      targetThreadId: null,
      captureId: "r1",
      startedAtMs: 250,
    } as const;
    // First event may already carry a partial if the hub coalesced ready + partial.
    notifyRemoteVoiceState({ ...base, partialText: "hello" }, "thread-a");
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old! hello");
    expect(getVoiceSnapshot()).toMatchObject({
      remote: true,
      phase: "recording",
      ownerDraftKey: "thread-a",
      startedAtMs: 250,
    });
    notifyRemoteVoiceState({ ...base, partialText: "hello world" }, "thread-b");
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe(
      "Ћ old! hello world",
    );
    const submit = vi.fn();
    queueSubmitAfterVoice("thread-a", "send", submit);
    notifyRemoteVoiceState({ ...base, phase: "transcribing" }, "thread-b");
    deliverRemoteDictation("thread-a", {
      text: "Hello world.",
      mode: "append",
      rawText: "hello world",
      cleaned: true,
    });
    notifyRemoteVoiceState({ ...base, phase: "idle", captureId: null }, "thread-b");
    await Promise.resolve();
    const state = useCockpitStore.getState();
    expect(state.draftsByThreadId["thread-a"]?.text).toBe("Ћ old! Hello world.");
    expect(state.lastDictationUndo).toMatchObject({
      draftKey: "thread-a",
      previousText: "Ћ old!",
      insertedText: "Hello world.",
      cleaned: true,
      rawDraftText: "Ћ old! hello world",
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith("send");
    expect(state.useRawDictationTranscript("thread-a")).toBe(true);
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe(
      "Ћ old! hello world",
    );
    expect(useCockpitStore.getState().undoLastDictation("thread-a")).toBe(true);
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old!");

    // Remote cancel (idle) reverts unedited live partial text.
    notifyRemoteVoiceState({ ...base, captureId: "r2", partialText: "draft" }, "thread-a");
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old! draft");
    notifyRemoteVoiceState({ ...base, captureId: null, phase: "idle" }, "thread-a");
    expect(useCockpitStore.getState().draftsByThreadId["thread-a"]?.text).toBe("Ћ old!");

    // Remote error keeps the live text and offers Undo.
    notifyRemoteVoiceState({ ...base, captureId: "r3", partialText: "temp" }, "thread-a");
    notifyRemoteVoiceState(
      { ...base, captureId: "r3", phase: "error", errorMessage: "failed" },
      "thread-a",
    );
    expect(draft()).toBe("Ћ old! temp");
    expect(useCockpitStore.getState().undoLastDictation("thread-a")).toBe(true);
    expect(draft()).toBe("Ћ old!");

    notifyRemoteVoiceState({ ...base, captureId: "r4", partialText: "keep" }, "thread-a");
    original.updateThreadDraft("thread-a", (current) => ({ ...current, text: "manual edit" }));
    notifyRemoteVoiceState({ ...base, captureId: null, phase: "idle" }, "thread-a");
    expect(draft()).toBe("manual edit");
  });

  it("publishes nothing when a remote state repeats", () => {
    setup();
    cancelRecording();
    notifyRemoteVoiceState({ ...remote, partialText: "hello" }, "thread-a");
    const before = getVoiceSnapshot();
    notifyRemoteVoiceState({ ...remote, partialText: "hello" }, "thread-a");
    expect(getVoiceSnapshot()).toBe(before);
  });

  it("meters only the active CLI recording without republishing the session", () => {
    setup();
    const level = { type: "voiceLevel", source: "voice_control", rms: 0.25, peak: 0.5 } as const;
    const version = () => getVoiceLevelSnapshot().levelVersion;
    let before = version();
    notifyRemoteVoiceLevel({ ...level, captureId: "r1" });
    expect(version()).toBe(before);
    cancelRecording();
    notifyRemoteVoiceState(remote, "thread-a");
    const session = getVoiceSnapshot();
    before = version();
    notifyRemoteVoiceLevel({ ...level, captureId: "other" });
    expect(version()).toBe(before);
    notifyRemoteVoiceLevel({ ...level, captureId: "r1" });
    const { levels, peaks, next } = getVoiceLevelSnapshot();
    expect([levels[0], peaks[0], next, version()]).toEqual([0.25, 0.5, 1, before + 1]);
    expect(getVoiceSnapshot()).toBe(session);
    notifyRemoteVoiceState({ ...remote, phase: "transcribing" }, "thread-a");
    notifyRemoteVoiceLevel({ ...level, captureId: "r1" });
    expect(version()).toBe(before + 1);
  });

  it("flags two quiet seconds and recent clipping", () => {
    const start = 1_000_000;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const { handlers, input } = setup();
    handlers.onValue(ready);
    const sample = (atMs: number, rms: number, peak = rms) => {
      vi.setSystemTime(start + atMs);
      handlers.onValue({ type: "level", captureId: "a", rms, peak, elapsedMs: atMs });
      const { silent, clipping } = getVoiceLevelSnapshot();
      return { silent, clipping };
    };
    expect(sample(0, 0.004)).toEqual({ silent: false, clipping: false });
    expect(sample(1999, 0.004).silent).toBe(false);
    expect(sample(2000, 0.004).silent).toBe(true);
    expect(sample(2050, 0.005).silent).toBe(false);
    expect(sample(4049, 0).silent).toBe(false);
    expect(sample(4050, 0).silent).toBe(true);
    expect(sample(5000, 0.3, 0.98)).toEqual({ silent: false, clipping: true });
    expect(sample(6499, 0.3).clipping).toBe(true);
    expect(sample(6500, 0.3).clipping).toBe(false);
    sample(9000, 0, 1);
    cancelRecording();
    startRecording(input);
    expect(getVoiceLevelSnapshot()).toMatchObject({ silent: false, clipping: false });
  });

  it("marks only the live words, follows edits around them and clears with the capture", () => {
    const { handlers } = setup();
    const marked = () => {
      const span = getVoiceLiveSpan("thread-a");
      expect(getVoiceSnapshot().liveSpan).toBe(span);
      return span && draft()!.slice(span.start, span.end);
    };
    handlers.onValue(ready);
    // The selection the words will replace is not tentative text.
    expect(marked()).toBeNull();
    handlers.onValue({ type: "partial", captureId: "a", text: "live words" });
    expect(marked()).toBe("live words");
    expect(getVoiceLiveSpan("thread-b")).toBeNull();
    original.updateThreadDraft("thread-a", (current) => ({
      ...current,
      text: "Typed " + current.text,
    }));
    expect(marked()).toBe("live words");
    handlers.onValue({
      type: "transcribing",
      captureId: "a",
      durationMs: 1,
      truncatedByCap: false,
      transport: "dual_pass",
    });
    expect(marked()).toBe("live words");
    expect(getVoiceSnapshot().transport).toBe("dual_pass");
    // Editing the words themselves hands them to the user.
    original.updateThreadDraft("thread-a", (current) => ({
      ...current,
      text: current.text.replace("live", "my"),
    }));
    expect(marked()).toBeNull();
    handlers.onValue(completed);
    expect(getVoiceSnapshot()).toMatchObject({ phase: "idle", liveSpan: null, transport: null });
  });

  it.each(["complete", "cancel"])("clears the live span on %s", (end) => {
    const { handlers } = setup();
    handlers.onValue(ready);
    handlers.onValue({ type: "partial", captureId: "a", text: "live" });
    expect(getVoiceLiveSpan("thread-a")).toEqual({ start: 2, end: 6 });
    if (end === "cancel") cancelRecording();
    else handlers.onValue({ ...completed, cleanupPending: true });
    expect(getVoiceLiveSpan("thread-a")).toBeNull();
    expect(getVoiceSnapshot().liveSpan).toBeNull();
  });

  it("keeps the CLI transport and the time limit notice until dismissed or the next recording", () => {
    const { input } = setup();
    cancelRecording();
    const limited = () => {
      const { phase, truncatedByCap, ownerDraftKey } = getVoiceSnapshot();
      return { phase, truncatedByCap, ownerDraftKey };
    };
    const notice = { phase: "idle", truncatedByCap: true, ownerDraftKey: "thread-a" };
    const finishAtLimit = (captureId: string) => {
      const command = { ...remote, captureId };
      notifyRemoteVoiceState(command, "thread-a");
      notifyRemoteVoiceState(
        { ...command, phase: "transcribing", truncatedByCap: true, transport: "batch" },
        "thread-a",
      );
      expect(getVoiceSnapshot().transport).toBe("batch");
      deliverRemoteDictation("thread-a", { text: "done", mode: "append", captureId });
      notifyRemoteVoiceState({ ...command, phase: "idle", truncatedByCap: true }, "thread-a");
    };
    finishAtLimit("r1");
    expect(limited()).toEqual(notice);
    expect(useCockpitStore.getState().voiceBusyDraftKey).toBeNull();
    dismissNotice();
    expect(limited()).toEqual({ phase: "idle", truncatedByCap: false, ownerDraftKey: null });
    finishAtLimit("r2");
    expect(limited()).toEqual(notice);
    startRecording(input);
    expect(limited()).toMatchObject({ phase: "starting", truncatedByCap: false });
    dismissNotice();
    expect(getVoiceSnapshot().phase).toBe("starting");
  });

  it("inserts a CLI dictation without partials at the focused caret", () => {
    setup();
    cancelRecording();
    const field = mountField("thread-a");
    field.focus();
    field.setSelectionRange(1, 1);
    notifyRemoteVoiceState(remote, "thread-a");
    deliverRemoteDictation("thread-a", { text: "fast", mode: "append", captureId: "r1" });
    expect(draft()).toBe("Ћ fast old!");
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(original.undoLastDictation("thread-a")).toBe(true);
    expect(draft()).toBe("Ћ old!");
  });

  it("reverts the previous capture's live text when its idle state was coalesced away", () => {
    setup();
    cancelRecording();
    notifyRemoteVoiceState({ ...remote, partialText: "stale" }, "thread-a");
    notifyRemoteVoiceState({ ...remote, captureId: "r2", partialText: "fresh" }, "thread-a");
    expect(draft()).toBe("Ћ old! fresh");
  });

  it("inserts unrelated dictation without completing the recording", () => {
    setup();
    cancelRecording();
    notifyRemoteVoiceState({ ...remote, captureId: "r2", partialText: "live" }, "thread-a");
    deliverRemoteDictation("thread-b", { text: "old", mode: "append", captureId: "r1" });
    expect(draft("thread-b")).toBe("old");
    expect(getVoiceSnapshot()).toMatchObject({ phase: "recording", captureId: "r2" });
    deliverRemoteDictation("thread-a", { text: "live words", mode: "append", captureId: "r2" });
    expect(draft()).toBe("Ћ old! live words");
    expect(getVoiceSnapshot().phase).toBe("idle");
  });

  const second = { ...remote, captureId: "r2", partialText: "second" };
  const deliver = (captureId: string, text: string) =>
    deliverRemoteDictation("thread-a", { text, mode: "append", captureId });

  it.each(["normal", "reconnect", "no partial"])(
    "keeps overlapping CLI dictation in capture order (%s)",
    (scenario) => {
      original.updateThreadDraft("thread-a", (current) => ({ ...current, text: "Base." }));
      const first = scenario === "no partial" ? remote : { ...remote, partialText: "one" };
      notifyRemoteVoiceState(first, "thread-a");
      notifyRemoteVoiceState({ ...remote, phase: "cleaning" }, "thread-a");
      notifyRemoteVoiceState(second, "thread-a");
      if (scenario !== "no partial") expect(draft()).toBe("Base. one second");
      if (scenario === "reconnect") {
        notifyVoiceDisconnect();
        expect(getVoiceSnapshot().phase).toBe("idle");
        expect(remoteVoiceDraftKey("r1")).toBe("thread-a");
        expect(remoteVoiceDraftKey("r2")).toBe("thread-a");
        notifyRemoteVoiceState(second, "thread-b");
        notifyRemoteVoiceState({ ...remote, phase: "cleaning", partialText: "one" }, "thread-b");
        expect(draft()).toBe("Base. one second");
      }
      deliver("r1", "First.");
      expect(getVoiceSnapshot()).toMatchObject({ captureId: "r2", phase: "recording" });
      expect(draft()).toBe("Base. First. second");
      notifyRemoteVoiceState({ ...second, partialText: "second phrase" }, "thread-a");
      expect(draft()).toBe("Base. First. second phrase");
      deliver("r2", "Second.");
      expect(draft()).toBe("Base. First. Second.");
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(draft()).toBe("Base. First.");
    },
  );

  it("rebases the later span even when both captures start with identical words", () => {
    notifyRemoteVoiceState({ ...remote, partialText: "go" }, "thread-a");
    notifyRemoteVoiceState({ ...remote, phase: "cleaning" }, "thread-a");
    notifyRemoteVoiceState({ ...second, partialText: "go" }, "thread-a");
    deliver("r1", "go go now.");
    deliver("r2", "Go home.");
    expect(draft()).toBe("go go now. Go home.");
  });

  it("rebases pending frames and preserves the newer recording's caret", () => {
    const runFrames = stubFrames();
    const field = mountField("thread-a");
    field.focus();
    notifyRemoteVoiceState({ ...remote, partialText: "one" }, "thread-a");
    notifyRemoteVoiceState({ ...remote, phase: "cleaning" }, "thread-a");
    notifyRemoteVoiceState(second, "thread-a");
    runFrames();
    runFrames();
    expect(draft()).toBe("one second");
    expect(field.selectionStart).toBe(field.value.length);
    deliver("r1", "First.");
    runFrames();
    expect(draft()).toBe("First. second");
    expect(field.selectionStart).toBe(field.value.length);
    cancelRecording();
    expect(draft()).toBe("First.");
  });

  it("keeps an earlier failed capture with undo and reports its error while recording", () => {
    notifyRemoteVoiceState({ ...remote, partialText: "first" }, "thread-a");
    notifyRemoteVoiceState({ ...remote, phase: "transcribing" }, "thread-a");
    notifyRemoteVoiceState(second, "thread-a");
    notifyRemoteVoiceState({ ...remote, phase: "error", errorMessage: "lost" }, "thread-a");
    expect(getVoiceSnapshot()).toMatchObject({ captureId: "r2", phase: "recording" });
    expect(useCockpitStore.getState().lastError).toBe("lost");
    expect(draft()).toBe("first second");
    expect(useCockpitStore.getState().lastDictationUndo?.previousText).toBe("second");
    deliver("r2", "Second.");
    expect(draft()).toBe("first Second.");
  });

  it("allows CLI controls and live text while an in-app stream is finalizing", async () => {
    const { handlers, unsubscribe, stopVoiceCapture } = setup();
    handlers.onValue(ready);
    handlers.onValue({ type: "partial", captureId: "a", text: "one" });
    handlers.onValue({
      type: "transcribing",
      captureId: "a",
      durationMs: 10,
      truncatedByCap: false,
    });
    notifyRemoteVoiceState(second, "thread-a");
    expect(getVoiceSnapshot()).toMatchObject({ remote: true, captureId: "r2", phase: "recording" });
    expect(draft()).toBe("Ћ one second!");
    await stopRecording();
    expect(stopVoiceCapture).toHaveBeenCalledWith({ captureId: "r2" });
    handlers.onValue({ type: "cleaning", captureId: "a", rawText: "one" });
    handlers.onValue(completed);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(draft()).toBe("Ћ Џ second!");
    expect(getVoiceSnapshot()).toMatchObject({ captureId: "r2", phase: "recording" });
    deliver("r2", "Two");
    expect(draft()).toBe("Ћ Џ Two!");
  });

  it("deduplicates replayed state and finals for the most recent 32 captures", () => {
    notifyRemoteVoiceState(remote, "thread-a");
    deliver("r1", "First.");
    notifyVoiceDisconnect();
    notifyRemoteVoiceState({ ...remote, partialText: "stale" }, "thread-a");
    deliver("r1", "First.");
    expect(draft()).toBe("First.");
    expect(getVoiceSnapshot().phase).toBe("idle");
    for (let i = 0; i < 32; i++) deliver(String(i), "next");
    deliver("r1", "again");
    expect(draft()).toBe("First." + " next".repeat(32) + " again");
  });

  it("drops late events of a cancelled capture", () => {
    setup();
    cancelRecording();
    notifyRemoteVoiceState({ ...remote, partialText: "live" }, "thread-a");
    cancelRecording();
    notifyRemoteVoiceState({ ...remote, phase: "transcribing" }, "thread-a");
    deliverRemoteDictation("thread-a", { text: "live", mode: "append", captureId: "r1" });
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(draft()).toBe("Ћ old!");
  });

  it("keeps CLI text over a disconnect and resumes the same capture without repeating it", () => {
    setup();
    cancelRecording();
    notifyRemoteVoiceState({ ...remote, partialText: "hello" }, "thread-a");
    notifyVoiceDisconnect();
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(draft()).toBe("Ћ old! hello");
    expect(useCockpitStore.getState().lastDictationUndo).toMatchObject({ previousText: "Ћ old!" });
    notifyRemoteVoiceState({ ...remote, partialText: "hello world" }, "thread-b");
    expect(draft()).toBe("Ћ old! hello world");
    notifyVoiceDisconnect();
    deliverRemoteDictation("thread-a", { text: "Hello world.", mode: "append", captureId: "r1" });
    expect(draft()).toBe("Ћ old! Hello world.");
  });

  it("keeps live text when the runtime resets", () => {
    const { handlers } = setup();
    handlers.onValue(ready);
    handlers.onValue({ type: "partial", captureId: "a", text: "live" });
    notifyVoiceRuntimeReset();
    expect(getVoiceSnapshot().phase).toBe("idle");
    expect(draft()).toBe("Ћ live!");
    expect(useCockpitStore.getState().lastDictationUndo).toMatchObject({ previousText: "Ћ old!" });
  });

  it.each(["cancel", "error", "reset", "clear"])("drops queued intent on %s", async (reason) => {
    const { handlers } = setup();
    const submit = vi.fn();
    queueSubmitAfterVoice("thread-b", "send", submit);
    expect(getVoiceSnapshot().queuedSubmitIntent).toBeNull();
    queueSubmitAfterVoice("thread-a", "send", submit);
    expect(getVoiceSnapshot().queuedSubmitIntent).toBe("send");
    if (reason === "cancel") cancelRecording();
    if (reason === "error")
      handlers.onError?.(new CockpitRpcError({ kind: "disconnected", message: "ended" }));
    if (reason === "reset") original.reset();
    if (reason === "clear") clearQueuedSubmit();
    handlers.onValue(completed);
    await Promise.resolve();
    expect(submit).not.toHaveBeenCalled();
    expect(getVoiceSnapshot().queuedSubmitIntent).toBeNull();
  });

  describe("cleanup after raw text", () => {
    const raw = {
      ...completed,
      text: "um hello world",
      rawText: "um hello world",
      cleanupPending: true,
    } as const;
    const applied = {
      type: "cleanupApplied",
      captureId: "a",
      text: "Hello, world",
      rawText: raw.rawText,
    } as const;
    const failed = { type: "cleanupFailed", captureId: "a", reason: "timeout" } as const;
    const undo = () => useCockpitStore.getState().lastDictationUndo;
    const type = (text: string) =>
      original.updateThreadDraft("thread-a", (current) => ({ ...current, text }));

    /** An in-app capture whose raw text is in the draft while its cleanup runs. */
    function deliverRaw(submit?: () => void) {
      const session = setup();
      const skipVoiceCleanup = vi.fn().mockResolvedValue({ skipped: true });
      useCockpitStore.setState({ skipVoiceCleanup });
      session.handlers.onValue(ready);
      if (submit) queueSubmitAfterVoice("thread-a", "send", submit);
      session.handlers.onValue(raw);
      session.handlers.onValue({ type: "cleaning", captureId: "a", rawText: raw.rawText });
      return { ...session, skipVoiceCleanup };
    }

    it("shows raw text at once, swaps in the cleaned text and toggles between both", () => {
      const { handlers, unsubscribe } = deliverRaw();
      expect(draft()).toBe("Ћ um hello world!");
      expect(getVoiceSnapshot()).toMatchObject({ phase: "cleaning", ownerDraftKey: "thread-a" });
      expect(useCockpitStore.getState().voiceBusyDraftKey).toBeNull();
      expect(undo()?.cleaned).toBeUndefined();

      handlers.onValue(applied);
      expect(draft()).toBe("Ћ Hello, world!");
      expect(getVoiceSnapshot().phase).toBe("idle");
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(undo()).toEqual({
        draftKey: "thread-a",
        previousText: "Ћ old!",
        insertedText: "Hello, world",
        cleaned: true,
        rawDraftText: "Ћ um hello world!",
        cleanedDraftText: "Ћ Hello, world!",
      });
      expect(original.useCleanedDictationTranscript("thread-a")).toBe(false);
      for (let i = 0; i < 2; i++) {
        expect(original.useRawDictationTranscript("thread-a")).toBe(true);
        expect(draft()).toBe("Ћ um hello world!");
        expect(original.useRawDictationTranscript("thread-a")).toBe(false);
        expect(original.useCleanedDictationTranscript("thread-a")).toBe(true);
        expect(draft()).toBe("Ћ Hello, world!");
      }
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(draft()).toBe("Ћ old!");
    });

    it("offers the cleaned text without touching a draft edited around the raw words", () => {
      const { handlers } = deliverRaw();
      type("Ћ um hello world! And more");
      expect(undo()).toBeNull();
      handlers.onValue(applied);
      expect(draft()).toBe("Ћ um hello world! And more");
      expect(getVoiceSnapshot().phase).toBe("idle");
      expect(undo()).toMatchObject({
        cleaned: false,
        cleanedDraftText: "Ћ Hello, world! And more",
      });
      expect(original.useCleanedDictationTranscript("thread-a")).toBe(true);
      expect(draft()).toBe("Ћ Hello, world! And more");
      expect(original.useRawDictationTranscript("thread-a")).toBe(true);
      expect(draft()).toBe("Ћ um hello world! And more");
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(draft()).toBe("Ћ old! And more");
    });

    it("suppresses the offer after edits inside the raw words", () => {
      const { handlers } = deliverRaw();
      type("Ћ um hello brave world!");
      handlers.onValue(applied);
      expect(original.useCleanedDictationTranscript("thread-a")).toBe(false);
      expect(draft()).toBe("Ћ um hello brave world!");
    });

    it.each(["sent", "cleared", "undone"])("stops the cleanup once raw text is %s", (action) => {
      const { handlers, unsubscribe, skipVoiceCleanup } = deliverRaw();
      if (action === "sent")
        original.clearSubmittedDraft("thread-a", { text: draft()!, attachmentIds: [] });
      if (action === "cleared") type("");
      if (action === "undone") original.undoLastDictation("thread-a");
      expect(getVoiceSnapshot().phase).toBe("idle");
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(skipVoiceCleanup).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
      type("next message");
      handlers.onValue(applied);
      expect(draft()).toBe("next message");
      expect(undo()).toBeNull();
    });

    it("leaves the draft alone while a send of the raw text is in flight", () => {
      const { handlers } = deliverRaw();
      expect(beginDraftSubmission("thread-a")).toBe(true);
      onTestFinished(() => endDraftSubmission("thread-a"));
      handlers.onValue(applied);
      expect(draft()).toBe("Ћ um hello world!");
      expect(undo()).toMatchObject({ cleaned: false, cleanedDraftText: "Ћ Hello, world!" });
      original.clearSubmittedDraft("thread-a", { text: draft()!, attachmentIds: [] });
      expect(draft()).toBeUndefined();
    });

    it.each([
      ["applied", applied, "Ћ Hello, world!"],
      ["failed", failed, "Ћ um hello world!"],
    ] as const)("sends a queued message only after cleanup %s", async (_, event, text) => {
      const submit = vi.fn();
      const { handlers } = deliverRaw(submit);
      await Promise.resolve();
      expect(submit).not.toHaveBeenCalled();
      expect(getVoiceSnapshot().queuedSubmitIntent).toBe("send");
      handlers.onValue(event);
      await Promise.resolve();
      expect(submit).toHaveBeenCalledExactlyOnceWith("send");
      expect(draft()).toBe(text);
    });

    it.each(["edit", "cancelled", "stream end"])(
      "never sends a queued message after %s",
      async (reason) => {
        const submit = vi.fn();
        const { handlers } = deliverRaw(submit);
        if (reason === "edit") {
          type("Ћ um hello world! wait");
          expect(getVoiceSnapshot()).toMatchObject({ phase: "cleaning", queuedSubmitIntent: null });
          type("Ћ um hello world!");
          handlers.onValue(applied);
        }
        if (reason === "cancelled") handlers.onValue({ type: "cancelled", captureId: "a" });
        if (reason === "stream end") handlers.onEnd?.();
        await Promise.resolve();
        expect(submit).not.toHaveBeenCalled();
        expect(getVoiceSnapshot()).toMatchObject({ phase: "idle", errorMessage: null });
        expect(draft()).toBe(reason === "edit" ? "Ћ Hello, world!" : "Ћ um hello world!");
      },
    );

    it("keeps the raw text and its Undo when the user cancels the cleanup", () => {
      const { handlers, cancelVoiceCapture } = deliverRaw();
      expect(cancelActiveVoiceCapture()).toBe(true);
      expect(cancelVoiceCapture).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
      handlers.onValue(applied);
      expect(draft()).toBe("Ћ um hello world!");
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(draft()).toBe("Ћ old!");
    });

    const remoteRaw = (captureId: string, text: string) =>
      deliverRemoteDictation("thread-a", {
        text,
        rawText: text,
        mode: "append",
        captureId,
        cleanupPending: true,
      });
    const remoteCleaned = (captureId: string, text: string, rawText: string) =>
      deliverRemoteDictation("thread-a", {
        text,
        rawText,
        cleaned: true,
        mode: "append",
        captureId,
        cleanupReplacement: true,
      });
    const cleaning = { ...remote, phase: "cleaning" } as const;
    const ended = { ...remote, phase: "idle" } as const;

    it("abandons cleanup and a queued send when Undo restores identical text", async () => {
      type("hello");
      const field = mountField("thread-a");
      field.focus();
      field.select();
      const submit = vi.fn();
      const skipVoiceCleanup = vi.fn().mockResolvedValue({ skipped: true });
      useCockpitStore.setState({ skipVoiceCleanup });
      notifyRemoteVoiceState(remote, "thread-a");
      remoteRaw("r1", "hello");
      expect(draft()).toBe("hello");
      queueSubmitAfterVoice("thread-a", "send", submit);
      expect(getVoiceSnapshot().queuedSubmitIntent).toBe("send");
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(getVoiceSnapshot()).toMatchObject({ phase: "idle", queuedSubmitIntent: null });
      expect(skipVoiceCleanup).toHaveBeenCalledExactlyOnceWith({ captureId: "r1" });
      remoteCleaned("r1", "Hello!", "hello");
      await Promise.resolve();
      expect(submit).not.toHaveBeenCalled();
      expect(draft()).toBe("hello");
      expect(undo()).toBeNull();
    });

    it("offers only the raw span after edits on both sides and disarms Send", async () => {
      const submit = vi.fn();
      notifyRemoteVoiceState(remote, "thread-a");
      remoteRaw("r1", "um one");
      queueSubmitAfterVoice("thread-a", "send", submit);
      type("before um one after");
      expect(getVoiceSnapshot()).toMatchObject({ phase: "cleaning", queuedSubmitIntent: null });
      remoteCleaned("r1", "One.", "um one");
      await Promise.resolve();
      expect(submit).not.toHaveBeenCalled();
      expect(draft()).toBe("before um one after");
      expect(original.useCleanedDictationTranscript("thread-a")).toBe(true);
      expect(draft()).toBe("before One. after");
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(draft()).toBe("before um one after");
    });

    it.each(["before after", "before um one um one after", "um one um one"])(
      "suppresses the offer when the raw span is missing or ambiguous in %s",
      (edited) => {
        notifyRemoteVoiceState(remote, "thread-a");
        remoteRaw("r1", "um one");
        type(edited);
        remoteCleaned("r1", "One.", "um one");
        expect(original.useCleanedDictationTranscript("thread-a")).toBe(false);
        expect(draft()).toBe(edited);
      },
    );

    it("keeps a cancelled peer out of Undo and both transcript versions", () => {
      type("Base.");
      notifyRemoteVoiceState(remote, "thread-a");
      remoteRaw("r1", "um one");
      notifyRemoteVoiceState({ ...second, partialText: "cancel me" }, "thread-a");
      remoteCleaned("r1", "One.", "um one");
      expect(draft()).toBe("Base. One. cancel me");
      expect(cancelRecording()).toBe(true);
      expect(draft()).toBe("Base. One.");
      expect(original.useRawDictationTranscript("thread-a")).toBe(true);
      expect(draft()).toBe("Base. um one");
      expect(original.useCleanedDictationTranscript("thread-a")).toBe(true);
      expect(draft()).toBe("Base. One.");
      expect(original.undoLastDictation("thread-a")).toBe(true);
      expect(draft()).toBe("Base.");
    });

    it("swaps CLI text once and ignores repeated or unknown replacements", () => {
      type("Base.");
      notifyRemoteVoiceState({ ...remote, partialText: "um on" }, "thread-a");
      remoteRaw("r1", "um one");
      notifyRemoteVoiceState(cleaning, "thread-a");
      expect(draft()).toBe("Base. um one");
      expect(getVoiceSnapshot()).toMatchObject({ remote: true, phase: "cleaning" });
      remoteCleaned("r1", "One.", "um one");
      remoteCleaned("r1", "Twice.", "um one");
      remoteCleaned("unknown", "Stray.", "stray");
      notifyRemoteVoiceState(ended, "thread-a");
      expect(draft()).toBe("Base. One.");
      expect(getVoiceSnapshot().phase).toBe("idle");
      expect(undo()).toMatchObject({ cleaned: true, rawDraftText: "Base. um one" });
    });

    it.each([
      ["finishes", {}, 1],
      ["is cancelled", { errorMessage: "cancelled" }, 0],
    ])("releases a queued CLI send only when cleanup %s", async (_, extra, sends) => {
      const submit = vi.fn();
      useCockpitStore.setState({ stopVoiceCapture: vi.fn().mockResolvedValue({ stopping: true }) });
      notifyRemoteVoiceState(remote, "thread-a");
      queueSubmitAfterVoice("thread-a", "send", submit);
      remoteRaw("r1", "um one");
      notifyRemoteVoiceState(cleaning, "thread-a");
      notifyRemoteVoiceState({ ...ended, ...extra }, "thread-a");
      await Promise.resolve();
      expect(submit).toHaveBeenCalledTimes(sends);
      expect(draft()).toBe("um one");
      expect(getVoiceSnapshot().phase).toBe("idle");
    });

    it("cleans overlapping CLI captures in any order without treating them as edits", () => {
      notifyRemoteVoiceState(remote, "thread-a");
      remoteRaw("r1", "um one.");
      notifyRemoteVoiceState(cleaning, "thread-a");
      notifyRemoteVoiceState({ ...remote, captureId: "r2", partialText: "um" }, "thread-a");
      expect(getVoiceSnapshot()).toMatchObject({ phase: "recording", captureId: "r2" });
      remoteRaw("r2", "um two.");
      expect(draft()).toBe("um one. um two.");
      remoteCleaned("r2", "Two.", "um two.");
      expect(draft()).toBe("um one. Two.");
      remoteCleaned("r1", "One.", "um one.");
      expect(draft()).toBe("One. Two.");
      expect(getVoiceSnapshot().phase).toBe("idle");
    });

    it("lets a CLI recording take over while an in-app capture is cleaned", () => {
      const { handlers } = deliverRaw();
      notifyRemoteVoiceState({ ...remote, partialText: "live" }, "thread-a");
      handlers.onValue(applied);
      expect(draft()).toBe("Ћ Hello, world live!");
      expect(getVoiceSnapshot()).toMatchObject({ phase: "recording", captureId: "r1" });
    });

    it("resumes a CLI cleanup after a disconnect", () => {
      notifyRemoteVoiceState(remote, "thread-a");
      remoteRaw("r1", "um one");
      const delivered = undo();
      notifyVoiceDisconnect();
      expect(getVoiceSnapshot().phase).toBe("idle");
      expect(undo()).toBe(delivered);
      notifyRemoteVoiceState(cleaning, "thread-b");
      expect(getVoiceSnapshot()).toMatchObject({ phase: "cleaning", ownerDraftKey: "thread-a" });
      remoteCleaned("r1", "One", "um one");
      expect(draft()).toBe("One");
      expect(getVoiceSnapshot().phase).toBe("idle");
    });

    it("populates maxDurationMs on CLI remote recordings so the last-15s countdown works", () => {
      useCockpitStore.setState({
        settings: {
          voice: { enabled: true, maxDurationMs: 60_000 },
        } as unknown as WireServerSettings,
      });
      notifyRemoteVoiceState(remote, "thread-a");
      expect(getVoiceSnapshot()).toMatchObject({
        remote: true,
        phase: "recording",
        maxDurationMs: 60_000,
      });
    });
  });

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
