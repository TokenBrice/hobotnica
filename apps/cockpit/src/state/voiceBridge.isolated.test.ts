import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  deliverRemoteDictation,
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

it("completes a dictation that arrives before the voice session has loaded", async () => {
  const applyDictation = vi.fn();
  notifyRemoteVoiceState(recording, "thread-a");
  deliverRemoteDictation("thread-a", { text: "hello", mode: "append" }, applyDictation);
  expect(remoteVoiceDraftKey()).toBeNull();
  expect((await loadVoiceSession()).phase).toBe("idle");
  expect(applyDictation).toHaveBeenCalledExactlyOnceWith({
    draftKey: "thread-a",
    text: "hello",
    mode: "append",
    rawText: undefined,
    cleaned: undefined,
  });
});

it("forgets a pending remote capture on idle and on reset", () => {
  notifyRemoteVoiceState(recording, "thread-a");
  notifyRemoteVoiceState({ ...recording, phase: "idle" }, "thread-a");
  expect(remoteVoiceDraftKey()).toBeNull();
  notifyRemoteVoiceState(recording, "thread-a");
  notifyVoiceRuntimeReset();
  expect(remoteVoiceDraftKey()).toBeNull();
});
