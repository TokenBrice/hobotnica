import type {
  WireVoiceCaptureSessionEvent,
  WireCockpitUiVoiceStateCommand,
  WireVoiceShortcutMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useSyncExternalStore } from "react";
import { getT } from "../i18n/index.ts";
import type { RpcSubscriptionHandle } from "../wire/rpcClient.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { errorMessageOf } from "./valueHelpers.ts";
import type { ComposerSendIntent } from "./cockpitHelpers.ts";
import {
  getVoicePaneTarget,
  registerVoiceBridge,
  type RemoteDictationInput,
  type VoicePaneTarget,
} from "./voiceBridge.ts";
import type { CockpitStoreState } from "./store/types.ts";
import {
  applyLiveVoiceTranscript,
  createLiveVoiceAnchor,
  restoreLiveVoiceDraft,
  type LiveVoiceAnchor,
} from "./voiceInsertion.ts";

interface VoiceSnapshot {
  readonly remote: boolean;
  readonly queuedSubmitIntent: ComposerSendIntent | null;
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
  readonly threadId?: string | null | undefined;
  readonly baselineText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly restoreCursor?: (offset: number, text: string) => void;
}

interface ActiveSession {
  readonly epoch: number;
  readonly draftKey?: string;
  liveAnchor?: LiveVoiceAnchor;
  stream?: RpcSubscriptionHandle;
  stopping: boolean;
  stopOnReady?: boolean;
  submit?: ((intent: ComposerSendIntent) => void) | undefined;
  hotkey?: { mode: "auto" | "hold"; pressedAtMs: number } | undefined;
}

const idle: VoiceSnapshot = {
  remote: false,
  queuedSubmitIntent: null,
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

export function resetVoiceSessionForTest(): void {
  active?.stream?.unsubscribe();
  active = null;
  snapshot = idle;
  levels.fill(0);
  levelSnapshot = { levels, next: 0, levelVersion: 0 };
  listeners.clear();
  levelListeners.clear();
}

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

function restoreActiveLiveDraft(session: ActiveSession | null) {
  if (!session?.draftKey || !session.liveAnchor) return;
  const state = useCockpitStore.getState();
  const currentText = state.draftsByThreadId[session.draftKey]?.text ?? "";
  const restored = restoreLiveVoiceDraft(session.liveAnchor, currentText);
  if (restored !== null) {
    state.updateThreadDraft(session.draftKey, (draft) => ({ ...draft, text: restored }));
  }
}

function finish(next = idle, options?: { readonly restoreLiveDraft?: boolean }) {
  const session = active;
  if (options?.restoreLiveDraft) restoreActiveLiveDraft(session);
  const stream = session?.stream;
  active = null;
  stream?.unsubscribe();
  publish(next);
}

function fail(errorCode: string, errorMessage: string) {
  finish(
    {
      ...idle,
      phase: "error",
      ownerDraftKey: snapshot.ownerDraftKey,
      errorCode,
      errorMessage,
    },
    { restoreLiveDraft: true },
  );
}

function current(session: ActiveSession) {
  if (active !== session) return false;
  if (session.epoch === useCockpitStore.getState().getVoiceRuntime().epoch) return true;
  finish();
  return false;
}

function restoreTextareaCursor(
  draftKey: string,
  getTextarea: () => HTMLTextAreaElement | null,
  offset: number,
  text: string,
) {
  if (typeof requestAnimationFrame !== "function") return;
  // Wait for the controlled value to commit without stealing focus from another pane or dialog.
  requestAnimationFrame(() => {
    const target = getTextarea();
    if (!target?.isConnected || target.dataset.draftKey !== draftKey || target.value !== text)
      return;
    if (offset === text.length) {
      target.scrollTop = target.scrollHeight;
    }
    const canFocus =
      document.activeElement === document.body && !target.closest('[data-pane-active="false"]');
    if (document.activeElement === target || canFocus) {
      target.setSelectionRange(offset, offset);
      if (canFocus) target.focus();
    }
  });
}

export function startFromPane(
  draftKey: string,
  { projectId, threadId, getTextarea }: VoicePaneTarget,
) {
  const field = getTextarea();
  if (!field || field.dataset.draftKey !== draftKey) return;
  return startRecording({
    draftKey,
    projectId,
    threadId,
    baselineText: field.value,
    selectionStart: field.selectionStart,
    selectionEnd: field.selectionEnd,
    restoreCursor: (offset, text) => restoreTextareaCursor(draftKey, getTextarea, offset, text),
  });
}

export function startRecording(input: Recording) {
  if (active) return;
  const { client, epoch } = useCockpitStore.getState().getVoiceRuntime();
  const { draftKey, projectId, threadId } = input;
  const session: ActiveSession = {
    epoch,
    draftKey,
    liveAnchor: createLiveVoiceAnchor(input),
    stopping: false,
  };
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
        if (session.stopOnReady) void stopRecording();
        break;
      case "level":
        levels[levelSnapshot.next] = event.rms;
        publishLevel((levelSnapshot.next + 1) % levels.length);
        break;
      case "partial": {
        const partial = event.text.trim();
        if (!partial || !session.liveAnchor) break;
        const state = useCockpitStore.getState();
        const currentText = state.draftsByThreadId[draftKey]?.text ?? "";
        const applied = applyLiveVoiceTranscript(session.liveAnchor, currentText, partial);
        session.liveAnchor = applied.nextAnchor;
        if (applied.text !== currentText) {
          state.updateThreadDraft(draftKey, (draft) => ({ ...draft, text: applied.text }));
          input.restoreCursor?.(applied.cursorOffset, applied.text);
        }
        break;
      }
      case "transcribing":
        publish({ ...snapshot, phase: "transcribing", truncatedByCap: event.truncatedByCap });
        break;
      case "cleaning":
        publish({ ...snapshot, phase: "cleaning" });
        break;
      case "completed": {
        const state = useCockpitStore.getState();
        const currentText = state.draftsByThreadId[draftKey]?.text ?? "";
        const anchor = session.liveAnchor ?? createLiveVoiceAnchor(input);
        const finalMerged = applyLiveVoiceTranscript(anchor, currentText, event.text);
        const rawDraftText =
          event.cleaned && event.rawText && event.rawText !== event.text
            ? applyLiveVoiceTranscript(anchor, currentText, event.rawText).text
            : undefined;
        state.applyExternalDictation({
          draftKey,
          text: finalMerged.text,
          mode: "replace",
          previousText: finalMerged.previousText,
          insertedText: event.text,
          rawText: event.rawText,
          cleaned: event.cleaned,
          rawDraftText,
        });
        complete(draftKey);
        input.restoreCursor?.(finalMerged.cursorOffset, finalMerged.text);
        break;
      }
      case "cancelled":
        finish(idle, { restoreLiveDraft: true });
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
    const cleanup = useCockpitStore.getState().settings?.voice?.cleanup;
    const stream = client.subscribe(
      "voice.captureSession",
      {
        projectId,
        ...(threadId ? { threadId } : {}),
        ...(cleanup?.enabled &&
          cleanup.consentedAt !== null && {
            draftContext: input.baselineText.slice(-4096),
          }),
      },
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
  return session;
}

export async function stopRecording() {
  const session = active;
  const { captureId, phase } = snapshot;
  if (!session || !current(session) || session.stopping) return;
  if (phase === "starting") {
    session.stopOnReady = true;
    return;
  }
  if (phase !== "recording" || !captureId) return;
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
  finish(idle, { restoreLiveDraft: true });
  return true;
}

export function dismissError() {
  if (snapshot.phase === "error") publish(idle);
}

export function queueSubmitAfterVoice(
  draftKey: string,
  intent: ComposerSendIntent,
  onReadyToSubmit: (intent: ComposerSendIntent) => void,
) {
  if (!active || !current(active) || snapshot.ownerDraftKey !== draftKey) return;
  active.submit = onReadyToSubmit;
  publish({ ...snapshot, queuedSubmitIntent: intent });
  void stopRecording();
}

export function clearQueuedSubmit() {
  if (!active || !active.submit) return;
  active.submit = undefined;
  publish({ ...snapshot, queuedSubmitIntent: null });
}

function complete(draftKey: string) {
  const { queuedSubmitIntent: intent } = snapshot;
  const session = active;
  const undo = useCockpitStore.getState().lastDictationUndo;
  finish();
  if (!session?.submit || !intent || undo?.draftKey !== draftKey) return;
  queueMicrotask(() => {
    const state = useCockpitStore.getState();
    if (
      !active &&
      state.getVoiceRuntime().epoch === session.epoch &&
      state.lastDictationUndo === undo &&
      state.draftsByThreadId[draftKey]?.text.trim()
    ) {
      session.submit?.(intent);
    }
  });
}

export function deliverRemoteDictation(
  draftKey: string,
  input: RemoteDictationInput,
  applyDictation?: CockpitStoreState["applyExternalDictation"],
) {
  const state = useCockpitStore.getState();
  const apply = applyDictation ?? state.applyExternalDictation;
  const session = active;
  if (
    session &&
    snapshot.remote &&
    session.draftKey === draftKey &&
    session.liveAnchor &&
    session.liveAnchor.lastRenderedText !== null
  ) {
    const currentText = state.draftsByThreadId[draftKey]?.text ?? "";
    const finalMerged = applyLiveVoiceTranscript(session.liveAnchor, currentText, input.text);
    const rawDraftText =
      input.cleaned && input.rawText && input.rawText !== input.text
        ? applyLiveVoiceTranscript(session.liveAnchor, currentText, input.rawText).text
        : undefined;
    apply({
      draftKey,
      text: finalMerged.text,
      mode: "replace",
      previousText: finalMerged.previousText,
      insertedText: input.text,
      rawText: input.rawText,
      cleaned: input.cleaned,
      rawDraftText,
    });
    complete(draftKey);
    const paneTarget = getVoicePaneTarget(draftKey);
    if (paneTarget) {
      restoreTextareaCursor(
        draftKey,
        paneTarget.getTextarea,
        finalMerged.cursorOffset,
        finalMerged.text,
      );
    }
    return;
  }
  apply({
    draftKey,
    text: input.text,
    mode: input.mode,
    rawText: input.rawText,
    cleaned: input.cleaned,
  });
  if (snapshot.remote && snapshot.ownerDraftKey === draftKey) complete(draftKey);
}

export async function skipCleanup() {
  const { phase, captureId } = snapshot;
  const session = active;
  if (!session || !current(session) || phase !== "cleaning" || !captureId) return;
  try {
    await useCockpitStore.getState().skipVoiceCleanup({ captureId });
  } catch (error) {
    if (current(session)) publish({ ...snapshot, errorMessage: errorMessageOf(error) });
  }
}

export function remoteState(command: WireCockpitUiVoiceStateCommand, draftKey: string) {
  if (active && !snapshot.remote) return;
  const { phase, captureId, startedAtMs, errorMessage, truncatedByCap, partialText } = command;
  if (phase === "idle") {
    if (snapshot.remote && (!captureId || snapshot.captureId === captureId)) {
      finish(idle, { restoreLiveDraft: true });
    }
    return;
  }
  const same = active && snapshot.captureId === captureId;
  if (!same && active && phase !== "recording") return;
  const previous = same ? snapshot : idle;
  const ownerDraftKey = previous.ownerDraftKey ?? draftKey;
  if (phase === "error") {
    finish(
      {
        ...idle,
        remote: true,
        phase,
        captureId,
        ownerDraftKey,
        errorMessage: errorMessage || getT("shell")("Voice capture failed."),
      },
      { restoreLiveDraft: true },
    );
    return;
  }
  if (!same) {
    const baselineText = useCockpitStore.getState().draftsByThreadId[ownerDraftKey]?.text ?? "";
    active = {
      epoch: useCockpitStore.getState().getVoiceRuntime().epoch,
      draftKey: ownerDraftKey,
      liveAnchor: createLiveVoiceAnchor({
        baselineText,
        selectionStart: baselineText.length,
        selectionEnd: baselineText.length,
      }),
      stopping: false,
    };
    levels.fill(0);
    publishLevel(0);
  }
  const partial = partialText?.trim();
  if (partial && active?.liveAnchor) {
    const state = useCockpitStore.getState();
    const currentText = state.draftsByThreadId[ownerDraftKey]?.text ?? "";
    const applied = applyLiveVoiceTranscript(active.liveAnchor, currentText, partial);
    active.liveAnchor = applied.nextAnchor;
    if (applied.text !== currentText) {
      state.updateThreadDraft(ownerDraftKey, (draft) => ({ ...draft, text: applied.text }));
      const paneTarget = getVoicePaneTarget(ownerDraftKey);
      if (paneTarget) {
        restoreTextareaCursor(
          ownerDraftKey,
          paneTarget.getTextarea,
          applied.cursorOffset,
          applied.text,
        );
      }
    }
  }
  publish({
    ...previous,
    remote: true,
    phase,
    captureId,
    ownerDraftKey,
    startedAtMs: startedAtMs ?? previous.startedAtMs,
    localStartedAtMs: previous.localStartedAtMs ?? startedAtMs ?? Date.now(),
    truncatedByCap: truncatedByCap ?? previous.truncatedByCap,
    errorMessage: errorMessage ?? null,
  });
}

const AUTO_HOLD_THRESHOLD_MS = 300;

export function pressHotkey(
  mode: WireVoiceShortcutMode,
  pressedAtMs: number,
  key: string,
  target?: VoicePaneTarget,
) {
  if (active) {
    if (mode !== "hold") void stopRecording();
    return;
  }
  if (!target || !useCockpitStore.getState().settings?.voice?.enabled) return;
  const session = startFromPane(key, target);
  if (session && mode !== "toggle") session.hotkey = { mode, pressedAtMs };
}

export function releaseHotkey(releasedAtMs: number | null) {
  if (!active?.hotkey) return;
  const { mode, pressedAtMs } = active.hotkey;
  active.hotkey = undefined;
  if (
    mode === "hold" ||
    releasedAtMs === null ||
    releasedAtMs - pressedAtMs >= AUTO_HOLD_THRESHOLD_MS
  ) {
    void stopRecording();
  }
}

registerVoiceBridge({
  cancelActive: cancelRecording,
  onRuntimeReset: () => finish(),
  actions: {
    getVoiceSnapshot,
    pressHotkey,
    releaseHotkey,
    remoteState,
    queueSubmitAfterVoice,
    deliverRemoteDictation,
  },
});
useCockpitStore.subscribe((state, previous) => {
  if (previous.settings?.voice?.enabled && !state.settings?.voice?.enabled) cancelRecording();
});
