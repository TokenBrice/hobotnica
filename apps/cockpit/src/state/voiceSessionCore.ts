import type {
  WireVoiceCaptureSessionEvent,
  WireCockpitUiVoiceStateCommand,
  WireVoiceShortcutMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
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
}

interface ActiveSession {
  readonly epoch: number;
  readonly draftKey: string;
  liveAnchor: LiveVoiceAnchor;
  /** Latest partial not yet written to the draft, and the frame that will write it. */
  pendingPartial?: string | undefined;
  frame?: number | undefined;
  /** Where the live words last left the caret; a caret elsewhere belongs to the user. */
  lastCaretOffset?: number;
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
const peaks = new Float32Array(64);
let levelSnapshot = { levels, peaks, next: 0, levelVersion: 0 };
let active: ActiveSession | null = null;
/** A CLI capture cut off by a disconnect; it resumes if the server reports the same capture again. */
let suspended: { readonly captureId: string; readonly session: ActiveSession } | null = null;
const MAX_CANCELLED_CAPTURES = 16;
const cancelledCaptureIds = new Set<string>();

function rememberCancelledCapture(captureId: string) {
  cancelledCaptureIds.delete(captureId);
  cancelledCaptureIds.add(captureId);
  if (cancelledCaptureIds.size > MAX_CANCELLED_CAPTURES) {
    const [oldest] = cancelledCaptureIds;
    cancelledCaptureIds.delete(oldest!);
  }
}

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
  if (active) dropPendingPartial(active);
  active?.stream?.unsubscribe();
  active = null;
  suspended = null;
  cancelledCaptureIds.clear();
  snapshot = idle;
  levels.fill(0);
  peaks.fill(0);
  levelSnapshot = { levels, peaks, next: 0, levelVersion: 0 };
  listeners.clear();
  levelListeners.clear();
}

function publishLevel(next: number) {
  levelSnapshot = { levels, peaks, next, levelVersion: levelSnapshot.levelVersion + 1 };
  for (const listener of levelListeners) listener();
}

function resetLevels() {
  levels.fill(0);
  peaks.fill(0);
  publishLevel(0);
}

function publish(next: VoiceSnapshot) {
  const changed = !shallow(snapshot, next);
  if (changed) snapshot = next;
  const voiceBusyDraftKey = active ? next.ownerDraftKey : null;
  if (useCockpitStore.getState().voiceBusyDraftKey !== voiceBusyDraftKey) {
    useCockpitStore.setState({ voiceBusyDraftKey });
  }
  if (!changed) return;
  for (const listener of listeners) listener();
}

const draftText = (draftKey: string) =>
  useCockpitStore.getState().draftsByThreadId[draftKey]?.text ?? "";

function paneTextarea(draftKey: string): HTMLTextAreaElement | null {
  // Looked up on every use: a draft can move to another pane while it is being dictated.
  const field = getVoicePaneTarget(draftKey)?.getTextarea();
  return field?.isConnected && field.dataset.draftKey === draftKey ? field : null;
}

const isComposing = (field: HTMLTextAreaElement | null) => field?.dataset.composing === "true";

/** Writes `text` through `write`, then puts the caret after the live words or back where the user had it. */
function writeAndRestoreCaret(
  session: ActiveSession,
  { text, cursorOffset, mapOffset }: ReturnType<typeof applyLiveVoiceTranscript>,
  write: () => void,
) {
  const { draftKey } = session;
  const field = paneTextarea(draftKey);
  // Read before the write: replacing a controlled value moves the browser caret.
  const caret =
    field && document.activeElement === field
      ? { start: field.selectionStart, end: field.selectionEnd }
      : null;
  write();
  if (typeof requestAnimationFrame !== "function") return;
  // Wait for the controlled value to commit without stealing focus from another pane or dialog.
  requestAnimationFrame(() => {
    const target = paneTextarea(draftKey);
    if (!target || target.value !== text || isComposing(target)) return;
    const focused = document.activeElement === target;
    const { lastCaretOffset } = session;
    if (
      focused &&
      caret &&
      lastCaretOffset !== undefined &&
      (caret.start !== lastCaretOffset || caret.end !== lastCaretOffset)
    ) {
      target.setSelectionRange(mapOffset(caret.start), mapOffset(caret.end));
      return;
    }
    if (cursorOffset === text.length) target.scrollTop = target.scrollHeight;
    const canFocus =
      document.activeElement === document.body && !target.closest('[data-pane-active="false"]');
    if (!focused && !canFocus) return;
    target.setSelectionRange(cursorOffset, cursorOffset);
    session.lastCaretOffset = cursorOffset;
    if (canFocus) target.focus();
  });
}

function dropPendingPartial(session: ActiveSession) {
  if (session.frame !== undefined) cancelAnimationFrame(session.frame);
  session.frame = undefined;
  session.pendingPartial = undefined;
}

function writePendingPartial(session: ActiveSession) {
  const { draftKey, pendingPartial } = session;
  if (pendingPartial === undefined) return;
  dropPendingPartial(session);
  const currentText = draftText(draftKey);
  const applied = applyLiveVoiceTranscript(session.liveAnchor, currentText, pendingPartial);
  session.liveAnchor = applied.nextAnchor;
  if (applied.text === currentText) return;
  writeAndRestoreCaret(session, applied, () =>
    useCockpitStore.getState().writeLiveDictationDraft(draftKey, applied.text),
  );
}

function queuePartial(session: ActiveSession, text: string | undefined) {
  const partial = text?.trim();
  if (!partial) return;
  session.pendingPartial = partial;
  const write = () => {
    session.frame = undefined;
    // Rewriting the field would break an IME composition. The next partial or the final catches up.
    if (!isComposing(paneTextarea(session.draftKey))) writePendingPartial(session);
  };
  if (typeof requestAnimationFrame !== "function") write();
  else session.frame ??= requestAnimationFrame(write);
}

function revertLiveDraft(session: ActiveSession) {
  dropPendingPartial(session);
  const restored = restoreLiveVoiceDraft(session.liveAnchor, draftText(session.draftKey));
  if (restored !== null) {
    useCockpitStore.getState().writeLiveDictationDraft(session.draftKey, restored);
  }
}

/** Keeps live words the capture can no longer finalize, with Undo back to the draft without them. */
function keepLiveDraft(session: ActiveSession) {
  writePendingPartial(session);
  const { draftKey, liveAnchor } = session;
  const text = draftText(draftKey);
  const previousText = restoreLiveVoiceDraft(liveAnchor, text);
  if (previousText === null || previousText === text) return;
  useCockpitStore.getState().applyExternalDictation({
    draftKey,
    text,
    mode: "replace",
    previousText,
    insertedText: liveAnchor.lastPartialText,
  });
}

function finalizeDictation(
  session: ActiveSession,
  input: Pick<RemoteDictationInput, "text" | "rawText" | "cleaned">,
  apply: CockpitStoreState["applyExternalDictation"],
) {
  dropPendingPartial(session);
  const { draftKey, liveAnchor } = session;
  const { text, rawText, cleaned } = input;
  const currentText = draftText(draftKey);
  const merged = applyLiveVoiceTranscript(liveAnchor, currentText, text, rawText);
  const rawDraftText =
    cleaned && rawText && rawText !== text
      ? applyLiveVoiceTranscript(liveAnchor, currentText, rawText).text
      : undefined;
  writeAndRestoreCaret(session, merged, () =>
    apply({
      draftKey,
      text: merged.text,
      mode: "replace",
      previousText: merged.previousText,
      insertedText: text,
      rawText,
      cleaned,
      rawDraftText,
    }),
  );
}

function finish(next = idle, liveDraft?: "keep" | "revert") {
  const session = active;
  if (session) {
    if (liveDraft === "revert") revertLiveDraft(session);
    else if (liveDraft === "keep") keepLiveDraft(session);
    else dropPendingPartial(session);
  }
  active = null;
  session?.stream?.unsubscribe();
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
    "keep",
  );
}

function current(session: ActiveSession) {
  if (active !== session) return false;
  if (session.epoch === useCockpitStore.getState().getVoiceRuntime().epoch) return true;
  finish(idle, "keep");
  return false;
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
  suspended = null;
  resetLevels();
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
        peaks[levelSnapshot.next] = event.peak;
        publishLevel((levelSnapshot.next + 1) % levels.length);
        break;
      case "partial":
        queuePartial(session, event.text);
        break;
      case "transcribing":
        publish({ ...snapshot, phase: "transcribing", truncatedByCap: event.truncatedByCap });
        break;
      case "cleaning":
        publish({ ...snapshot, phase: "cleaning" });
        break;
      case "completed":
        finalizeDictation(session, event, useCockpitStore.getState().applyExternalDictation);
        complete(draftKey);
        break;
      case "cancelled":
        finish(idle, "revert");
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
    const { stopping } = await useCockpitStore.getState().stopVoiceCapture({ captureId });
    // The recorder was not running yet or already ended, so a later stop must reach the server.
    if (!stopping) session.stopping = false;
  } catch (error) {
    if (current(session) && snapshot.phase === "recording")
      fail("stop_failed", errorMessageOf(error));
  }
}

/** The first cancel only disarms a queued send. The next one discards the capture. */
export function cancelRecording(): boolean {
  if (!active || !current(active)) return false;
  if (snapshot.queuedSubmitIntent !== null) {
    clearQueuedSubmit();
    return true;
  }
  return discardCapture();
}

function discardCapture(): boolean {
  const { captureId } = snapshot;
  if (!active || !current(active)) return false;
  // Before ready the stream interrupt alone targets this request. An unscoped cancel can hit another capture.
  if (captureId) {
    rememberCancelledCapture(captureId);
    void useCockpitStore
      .getState()
      .cancelVoiceCapture({ captureId })
      .catch(() => undefined);
  }
  finish(idle, "revert");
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

/** The remote session a dictation finalizes; a stale capture never completes a newer one. */
function sessionForDictation(draftKey: string, captureId: string | null | undefined) {
  if (active) {
    const matches = !captureId || !snapshot.captureId || snapshot.captureId === captureId;
    return snapshot.remote && active.draftKey === draftKey && matches ? active : null;
  }
  return captureId && suspended?.captureId === captureId && suspended.session.draftKey === draftKey
    ? suspended.session
    : null;
}

export function deliverRemoteDictation(
  draftKey: string,
  input: RemoteDictationInput,
  applyDictation?: CockpitStoreState["applyExternalDictation"],
) {
  const { captureId, mode, text, rawText, cleaned } = input;
  if (captureId && cancelledCaptureIds.has(captureId)) return;
  const apply = applyDictation ?? useCockpitStore.getState().applyExternalDictation;
  const session = sessionForDictation(draftKey, captureId);
  if (session && mode === "append") finalizeDictation(session, input, apply);
  else {
    // Undo of a full replacement must not bring back unfinished live words.
    const previousText = session
      ? (restoreLiveVoiceDraft(session.liveAnchor, draftText(draftKey)) ?? undefined)
      : undefined;
    apply({ draftKey, text, mode, previousText, rawText, cleaned });
  }
  if (session === null) return;
  suspended = null;
  if (session === active) complete(draftKey);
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

function startRemoteSession(draftKey: string): ActiveSession {
  const baselineText = draftText(draftKey);
  const field = paneTextarea(draftKey);
  const caret =
    field && document.activeElement === field && field.value === baselineText ? field : null;
  return {
    epoch: useCockpitStore.getState().getVoiceRuntime().epoch,
    draftKey,
    liveAnchor: createLiveVoiceAnchor({
      baselineText,
      selectionStart: caret?.selectionStart ?? baselineText.length,
      selectionEnd: caret?.selectionEnd ?? baselineText.length,
    }),
    stopping: false,
  };
}

export function remoteState(command: WireCockpitUiVoiceStateCommand, draftKey: string) {
  if (active && !snapshot.remote) return;
  const { phase, captureId, startedAtMs, errorMessage, truncatedByCap, partialText } = command;
  if (captureId && cancelledCaptureIds.has(captureId)) return;
  if (phase === "idle") {
    if (snapshot.remote && (!captureId || snapshot.captureId === captureId)) {
      finish(idle, "revert");
    }
    return;
  }
  const same = active && snapshot.captureId === captureId;
  if (!same && active && phase !== "recording") return;
  const previous = same ? snapshot : idle;
  const resumed = !same && suspended?.captureId === captureId ? suspended.session : null;
  const ownerDraftKey = previous.ownerDraftKey ?? resumed?.draftKey ?? draftKey;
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
      "keep",
    );
    return;
  }
  if (!same) {
    // The hub coalesces states, so the idle that ended the previous capture may never arrive.
    if (active) revertLiveDraft(active);
    active = resumed ?? startRemoteSession(ownerDraftKey);
    suspended = null;
    resetLevels();
  }
  if (active) queuePartial(active, partialText);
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

/** In-app captures fail through their own stream. A CLI capture has none, so release its controls here. */
export function suspendRemoteCapture() {
  if (!active || !snapshot.remote) return;
  const { captureId } = snapshot;
  const session = active;
  finish(idle, "keep");
  suspended = captureId ? { captureId, session } : null;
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
  onRuntimeReset: () => {
    finish(idle, "keep");
    suspended = null;
    cancelledCaptureIds.clear();
  },
  actions: {
    getVoiceSnapshot,
    pressHotkey,
    releaseHotkey,
    remoteState,
    queueSubmitAfterVoice,
    deliverRemoteDictation,
    suspendRemoteCapture,
  },
});
useCockpitStore.subscribe((state, previous) => {
  if (previous.settings?.voice?.enabled && !state.settings?.voice?.enabled) discardCapture();
});
