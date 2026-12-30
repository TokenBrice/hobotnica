import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { useCockpitStore } from "./cockpitStore.ts";
import {
  notifyRemoteDictation,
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
  useCockpitStore.setState({ activeThreadId: "thread-a" });
});

afterEach(() => {
  unregister();
  useCockpitStore.getState().reset();
});

/** Settles the bridge's own import first: both await the same module. */
async function loadVoiceSession() {
  const session = await import("./voiceSession.ts");
  await Promise.resolve();
  return session.getVoiceSnapshot();
}

it("pins a remote capture to its draft while the voice session is still loading", async () => {
  notifyRemoteVoiceState(recording);
  useCockpitStore.setState({ activeThreadId: "thread-b" });
  notifyRemoteVoiceState({ ...recording, phase: "transcribing" });
  expect(remoteVoiceDraftKey()).toBe("thread-a");
  expect(await loadVoiceSession()).toMatchObject({
    remote: true,
    phase: "transcribing",
    ownerDraftKey: "thread-a",
  });
});

it("completes a dictation that arrives before the voice session has loaded", async () => {
  notifyRemoteVoiceState(recording);
  notifyRemoteDictation("thread-a");
  expect(remoteVoiceDraftKey()).toBeNull();
  expect((await loadVoiceSession()).phase).toBe("idle");
});

it("forgets a pending remote capture on idle and on reset", () => {
  notifyRemoteVoiceState(recording);
  notifyRemoteVoiceState({ ...recording, phase: "idle" });
  expect(remoteVoiceDraftKey()).toBeNull();
  notifyRemoteVoiceState(recording);
  notifyVoiceRuntimeReset();
  expect(remoteVoiceDraftKey()).toBeNull();
});
