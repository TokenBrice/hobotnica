import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  deliverRemoteDictation,
  notifyRemoteVoiceLevel,
  notifyRemoteVoiceState,
  notifyVoiceRuntimeReset,
  registerVoiceBridge,
  remoteVoiceDraftKey,
} from "./voiceBridge.ts";

const recording = {
  type: "voiceStateChanged",
  source: "voice_control",
  phase: "recording",
  targetThreadId: null,
  captureId: "a",
  startedAtMs: 100,
} as const;

let unregister: () => void;

beforeEach(() => {
  // No actions yet: the lazy voice session has not loaded.
  unregister = registerVoiceBridge({ cancelActive: () => false, onRuntimeReset: () => {} });
});

afterEach(() => {
  unregister();
  notifyVoiceRuntimeReset();
});

/** Settles the bridge's own import first: both await the same module. */
async function loadVoiceSession() {
  const session = await import("./voiceSession.ts");
  await Promise.resolve();
  return session.getVoiceSnapshot();
}

it("pins a remote capture to its draft while the voice session is still loading", async () => {
  notifyRemoteVoiceState(recording, "thread-a");
  notifyRemoteVoiceState({ ...recording, phase: "transcribing" }, "thread-b");
  expect(remoteVoiceDraftKey()).toBe("thread-a");
  expect(await loadVoiceSession()).toMatchObject({
    remote: true,
    phase: "transcribing",
    ownerDraftKey: "thread-a",
  });
});

it("drops levels that arrive before the voice session has loaded", async () => {
  notifyRemoteVoiceState(recording, "thread-a");
  notifyRemoteVoiceLevel({
    type: "voiceLevel",
    source: "voice_control",
    captureId: "a",
    rms: 0.5,
    peak: 0.5,
  });
  expect(await loadVoiceSession()).toMatchObject({ remote: true, phase: "recording" });
  const { getVoiceLevelSnapshot } = await import("./voiceSession.ts");
  expect(getVoiceLevelSnapshot().next).toBe(0);
});

it("completes a dictation that arrives before the voice session has loaded", async () => {
  const applyDictation = vi.fn();
  notifyRemoteVoiceState(recording, "thread-a");
  deliverRemoteDictation("thread-a", { text: "hello", mode: "append" }, applyDictation);
  expect(remoteVoiceDraftKey()).toBeNull();
  expect((await loadVoiceSession()).phase).toBe("idle");
  expect(applyDictation).toHaveBeenCalledExactlyOnceWith({
    draftKey: "thread-a",
    text: "hello",
    mode: "replace",
    previousText: "",
    insertedText: "hello",
    rawText: undefined,
    cleaned: undefined,
    rawDraftText: undefined,
  });
});

it("loads the voice session to clean raw text of a capture it never saw", async () => {
  const applyDictation = vi.fn();
  const dictation = { rawText: "um hi", mode: "append", captureId: "late" } as const;
  deliverRemoteDictation(
    "thread-a",
    { ...dictation, text: "um hi", cleanupPending: true },
    applyDictation,
  );
  expect(remoteVoiceDraftKey("late")).toBeNull();
  await loadVoiceSession();
  expect(applyDictation).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ draftKey: "thread-a", text: "um hi" }),
  );
});

it("drops a replacement when the voice session never saw the raw text", () => {
  const applyDictation = vi.fn();
  deliverRemoteDictation(
    "thread-a",
    { text: "Hi", rawText: "um hi", mode: "append", captureId: "gone", cleanupReplacement: true },
    applyDictation,
  );
  expect(applyDictation).not.toHaveBeenCalled();
});

it("discards queued dictation when the runtime resets before the session loads", async () => {
  const applyDictation = vi.fn();
  notifyRemoteVoiceState(recording, "thread-a");
  deliverRemoteDictation(
    "thread-a",
    { text: "first", mode: "append", captureId: "a" },
    applyDictation,
  );
  deliverRemoteDictation("thread-a", { text: "second", mode: "append" }, applyDictation);
  notifyVoiceRuntimeReset();
  expect(applyDictation).not.toHaveBeenCalled();
  await loadVoiceSession();
  expect(applyDictation).not.toHaveBeenCalled();
});

it("keeps a newer pending capture when an older dictation arrives", () => {
  notifyRemoteVoiceState(recording, "thread-a");
  notifyRemoteVoiceState({ ...recording, phase: "cleaning" }, "thread-b");
  notifyRemoteVoiceState({ ...recording, captureId: "b" }, "thread-b");
  expect(remoteVoiceDraftKey("a")).toBe("thread-a");
  expect(remoteVoiceDraftKey("b")).toBe("thread-b");
  deliverRemoteDictation("thread-a", { text: "old", mode: "append", captureId: "a" }, vi.fn());
  expect(remoteVoiceDraftKey()).toBe("thread-b");
});

it("forgets a pending remote capture on idle and on reset", () => {
  notifyRemoteVoiceState(recording, "thread-a");
  notifyRemoteVoiceState({ ...recording, phase: "idle" }, "thread-a");
  expect(remoteVoiceDraftKey()).toBeNull();
  notifyRemoteVoiceState(recording, "thread-a");
  notifyVoiceRuntimeReset();
  expect(remoteVoiceDraftKey()).toBeNull();
});

it("applies queued dictation directly when the voice session fails to load", async () => {
  vi.resetModules();
  vi.doMock("./voiceSession.ts", () => {
    throw new Error("chunk unavailable");
  });
  onTestFinished(() => {
    vi.doUnmock("./voiceSession.ts");
    vi.resetModules();
  });
  const bridge = await import("./voiceBridge.ts");
  const applied: string[] = [];
  const settled = Promise.withResolvers<void>();
  bridge.notifyRemoteVoiceState(recording, "thread-a");
  for (const text of ["first", "second"]) {
    bridge.deliverRemoteDictation("thread-a", { text, mode: "append" }, (input) => {
      applied.push(input.text);
      if (applied.length === 2) settled.resolve();
    });
  }
  bridge.notifyRemoteVoiceState({ ...recording, captureId: "b" }, "thread-b");
  expect(bridge.remoteVoiceDraftKey()).toBe("thread-b");
  await settled.promise;
  expect(applied).toEqual(["first", "second"]);
  expect(bridge.remoteVoiceDraftKey()).toBeNull();
});
