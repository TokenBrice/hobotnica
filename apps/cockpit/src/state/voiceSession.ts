import type { WireVoiceCaptureSessionEvent } from "@hobotnica/contracts/cockpitWireTypes";
import { useSyncExternalStore } from "react";
import { getT } from "../i18n/index.ts";
import type { RpcSubscriptionHandle } from "../wire/rpcClient.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { errorMessageOf } from "./valueHelpers.ts";
import { registerVoiceBridge } from "./voiceBridge.ts";
import { mergeVoiceTranscript } from "./voiceInsertion.ts";

interface VoiceSnapshot {
  readonly phase: "idle" | "starting" | "recording" | "transcribing" | "cleaning" | "error";
  readonly captureId: string | null;
  readonly ownerDraftKey: string | null;
  readonly startedAtMs: number | null;
  readonly localStartedAtMs: number | null;
  readonly maxDurationMs: number | null;
  readonly truncatedByCap: boolean;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

interface Recording {
  readonly draftKey: string;
  readonly projectId: string | null;
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly restoreCursor?: (offset: number, text: string) => void;
}

interface ActiveSession {
  readonly epoch: number;
  stream?: RpcSubscriptionHandle;
  stopping: boolean;
}

const idle: VoiceSnapshot = {
  phase: "idle",
  captureId: null,
  ownerDraftKey: null,
  startedAtMs: null,
  localStartedAtMs: null,
  maxDurationMs: null,
  truncatedByCap: false,
  errorCode: null,
  errorMessage: null,
};
let snapshot = idle;
const listeners = new Set<() => void>();
const levelListeners = new Set<() => void>();
const levels = new Float32Array(64);
let levelSnapshot = { levels, next: 0, levelVersion: 0 };
let active: ActiveSession | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getVoiceSnapshot = () => snapshot;
export function useVoiceSession() {
  return useSyncExternalStore(subscribe, getVoiceSnapshot);
}

export function subscribeVoiceLevels(listener: () => void) {
  levelListeners.add(listener);
  return () => levelListeners.delete(listener);
}

export const getVoiceLevelSnapshot = () => levelSnapshot;

function publishLevel(next: number) {
  levelSnapshot = { levels, next, levelVersion: levelSnapshot.levelVersion + 1 };
  for (const listener of levelListeners) listener();
}

function publish(next: VoiceSnapshot) {
  snapshot = next;
  const voiceBusyDraftKey = active ? next.ownerDraftKey : null;
  if (useCockpitStore.getState().voiceBusyDraftKey !== voiceBusyDraftKey) {
    useCockpitStore.setState({ voiceBusyDraftKey });
  }
  for (const listener of listeners) listener();
}

function finish(next = idle) {
  const stream = active?.stream;
  active = null;
  stream?.unsubscribe();
  publish(next);
}

function fail(errorCode: string, errorMessage: string) {
  finish({
    ...idle,
    phase: "error",
    ownerDraftKey: snapshot.ownerDraftKey,
    errorCode,
    errorMessage,
  });
}

function current(session: ActiveSession) {
  if (active !== session) return false;
  if (session.epoch === useCockpitStore.getState().getVoiceRuntime().epoch) return true;
  finish();
  return false;
}

export function startRecording(input: Recording) {
  if (active) return;
  const { client, epoch } = useCockpitStore.getState().getVoiceRuntime();
  const { draftKey, projectId } = input;
  const session: ActiveSession = { epoch, stopping: false };
  active = session;
  levels.fill(0);
  publishLevel(0);
  publish({ ...idle, phase: "starting", ownerDraftKey: draftKey });
  if (!client) {
    fail("disconnected", getT("shell")("Connect to the server to record audio."));
    return;
  }

  const onValue = (event: WireVoiceCaptureSessionEvent) => {
    if (!current(session)) return;
    if (snapshot.captureId && event.captureId && snapshot.captureId !== event.captureId) return;
    switch (event.type) {
      case "ready":
        publish({
          ...snapshot,
          phase: "recording",
          captureId: event.captureId,
          startedAtMs: event.startedAtMs,
          localStartedAtMs: Date.now(),
          maxDurationMs: event.maxDurationMs,
        });
        break;
      case "level":
        levels[levelSnapshot.next] = event.rms;
        publishLevel((levelSnapshot.next + 1) % levels.length);
        break;
      case "transcribing":
        publish({ ...snapshot, phase: "transcribing", truncatedByCap: event.truncatedByCap });
        break;
      case "cleaning":
        publish({ ...snapshot, phase: "cleaning" });
        break;
      case "completed": {
        const state = useCockpitStore.getState();
        const currentText = state.draftsByThreadId[draftKey]?.text ?? "";
        const { text, cursorOffset } = mergeVoiceTranscript({
          ...input,
          currentText,
          transcript: event.text,
        });
        state.applyExternalDictation({ draftKey, text, mode: "replace", insertedText: event.text });
        finish();
        input.restoreCursor?.(cursorOffset, text);
        break;
      }
      case "cancelled":
        finish();
        break;
      case "error":
        fail(event.code, event.message);
        break;
    }
  };
  const onError = (error: unknown) => {
    if (current(session)) fail("stream_error", errorMessageOf(error));
  };
  try {
    const stream = client.subscribe(
      "voice.captureSession",
      { projectId },
      {
        onValue,
        onError,
        onEnd: () => {
          if (current(session))
            fail("stream_ended", getT("shell")("Voice capture ended unexpectedly."));
        },
      },
    );
    if (current(session)) session.stream = stream;
    else stream.unsubscribe();
  } catch (error) {
    onError(error);
  }
}

export async function stopRecording() {
  const session = active;
  const { captureId, phase } = snapshot;
  if (!session || !current(session) || session.stopping || phase !== "recording" || !captureId)
    return;
  session.stopping = true;
  try {
    await useCockpitStore.getState().stopVoiceCapture({ captureId });
  } catch (error) {
    if (current(session) && snapshot.phase === "recording")
      fail("stop_failed", errorMessageOf(error));
  }
}

export function cancelRecording(): boolean {
  const { captureId } = snapshot;
  if (!active || !current(active)) return false;
  // Before ready the stream interrupt alone targets this request. An unscoped cancel can hit another capture.
  if (captureId)
    void useCockpitStore
      .getState()
      .cancelVoiceCapture({ captureId })
      .catch(() => undefined);
  finish();
  return true;
}

export function dismissError() {
  if (snapshot.phase === "error") publish(idle);
}

registerVoiceBridge({ cancelActive: cancelRecording, onRuntimeReset: () => finish() });
useCockpitStore.subscribe((state, previous) => {
  if (previous.settings?.voice?.enabled && !state.settings?.voice?.enabled) cancelRecording();
});
