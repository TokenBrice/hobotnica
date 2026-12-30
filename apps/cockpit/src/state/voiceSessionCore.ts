import type {
  WireVoiceCaptureSessionEvent,
  WireCockpitUiVoiceLevelCommand,
  WireCockpitUiVoiceStateCommand,
  WireVoiceShortcutMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import { getT } from "../i18n/index.ts";
import type { RpcSubscriptionHandle } from "../wire/rpcClient.ts";
import { beginDraftSubmission, endDraftSubmission } from "./boardFeedbackContext.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { errorMessageOf } from "./valueHelpers.ts";
import type { ComposerSendIntent } from "./cockpitHelpers.ts";
import {
  getVoicePaneTarget,
  markDelivered,
  wasDelivered,
  registerVoiceBridge,
  setVoiceLiveSpan,
  type RemoteDictationInput,
  type VoiceLiveSpan,
  type VoicePaneTarget,
} from "./voiceBridge.ts";
import type { CockpitStoreState } from "./store/types.ts";
import {
  applyLiveVoiceTranscript,
  createLiveVoiceAnchor,
  restoreLiveVoiceDraft,
  reconcileAnchor,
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
  /** Outlives a completed capture, with its `ownerDraftKey`, until dismissed or the next recording. */
  readonly truncatedByCap: boolean;
  readonly transport: "live" | "batch" | "dual_pass" | null;
  readonly liveSpan: VoiceLiveSpan | null;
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
  state: VoiceSnapshot;
  readonly order: number;
  suspended?: boolean;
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
  /** Set while the delivered raw text waits for its cleaned version. `liveAnchor` then spans that text. */
  cleanup?:
    | {
        readonly rawText: string;
        rawDraftText: string;
        readonly expectedUndo: CockpitStoreState["lastDictationUndo"];
      }
    | undefined;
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
  transport: null,
  liveSpan: null,
  errorCode: null,
  errorMessage: null,
};
let snapshot = idle;
const listeners = new Set<() => void>();
const levelListeners = new Set<() => void>();
const levels = new Float32Array(64);
const peaks = new Float32Array(64);
const initialLevels = { levels, peaks, next: 0, levelVersion: 0, silent: false, clipping: false };
let levelSnapshot = initialLevels;
let quietSinceMs: number | null = null;
let lastClipAtMs = Number.NEGATIVE_INFINITY;
let active: ActiveSession | null = null;
let nextOrder = 0;
const remoteCapturesById = new Map<string | null, ActiveSession>();
const finalizingLocal = new Map<string | null, ActiveSession>();

function sessions() {
  const all = [...remoteCapturesById.values(), ...finalizingLocal.values()];
  if (active && !active.state.remote) all.push(active);
  return all;
}

function draftPeers(session: ActiveSession) {
  return sessions().filter((other) => other !== session && other.draftKey === session.draftKey);
}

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
  resetSessions(false);
  listeners.clear();
  levelListeners.clear();
  snapshot = idle;
  resetLevels();
  levelSnapshot = initialLevels;
}

function publishLevel(next: number, silent = false, clipping = false) {
  const levelVersion = levelSnapshot.levelVersion + 1;
  levelSnapshot = { levels, peaks, next, levelVersion, silent, clipping };
  for (const listener of levelListeners) listener();
}

function resetLevels() {
  levels.fill(0);
  peaks.fill(0);
  quietSinceMs = null;
  lastClipAtMs = Number.NEGATIVE_INFINITY;
  publishLevel(0);
}

const SILENCE_RMS = 0.005;
const SILENCE_HINT_MS = 2000;
// Speech RMS never nears full scale, so clipping shows only in the sample peak.
export const CLIPPING_PEAK = 0.98;
const CLIPPING_HINT_MS = 1500;

function pushLevel({ rms, peak }: { readonly rms: number; readonly peak: number }) {
  const { next } = levelSnapshot;
  const now = Date.now();
  levels[next] = rms;
  peaks[next] = peak;
  if (quietSinceMs === null || rms >= SILENCE_RMS) quietSinceMs = now;
  if (peak >= CLIPPING_PEAK) lastClipAtMs = now;
  publishLevel(
    (next + 1) % levels.length,
    now - quietSinceMs >= SILENCE_HINT_MS,
    now - lastClipAtMs < CLIPPING_HINT_MS,
  );
}

/** The live words of `session` in the draft as it reads now, including edits since the last partial. */
function tentativeSpan({ state, cleanup, liveAnchor, draftKey }: ActiveSession) {
  const { phase } = state;
  if (cleanup || (phase !== "recording" && phase !== "transcribing")) return null;
  // Until something is rendered the anchor spans the selection, not live words.
  if (liveAnchor.lastRenderedText === null) return null;
  const { liveStart: start, liveEnd: end } = reconcileAnchor(liveAnchor, draftText(draftKey));
  if (end <= start) return null;
  const { liveSpan } = snapshot;
  return liveSpan?.start === start && liveSpan.end === end ? liveSpan : { start, end };
}

function publish(next: VoiceSnapshot) {
  if (active) {
    active.state = next;
    const liveSpan = tentativeSpan(active);
    if (next.liveSpan !== liveSpan) active.state = next = { ...next, liveSpan };
  }
  const changed = !shallow(snapshot, next);
  if (changed) snapshot = next;
  // Delivered raw text can be edited and sent like any other draft.
  const voiceBusyDraftKey = active && !active.cleanup ? next.ownerDraftKey : null;
  if (useCockpitStore.getState().voiceBusyDraftKey !== voiceBusyDraftKey) {
    useCockpitStore.setState({ voiceBusyDraftKey });
  }
  if (!changed) return;
  setVoiceLiveSpan(next.ownerDraftKey, next.liveSpan);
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
  const composing = isComposing(field);
  const foreground = session === active;
  // Read before the write: replacing a controlled value moves the browser caret.
  const caret =
    field && document.activeElement === field
      ? { start: field.selectionStart, end: field.selectionEnd }
      : null;
  rebasePeers(session, text);
  write();
  if (composing || typeof requestAnimationFrame !== "function") return;
  // Wait for the controlled value to commit without stealing focus from another pane or dialog.
  requestAnimationFrame(() => {
    const target = paneTextarea(draftKey);
    if (!target || target.value !== text || isComposing(target)) return;
    const focused = document.activeElement === target;
    const { lastCaretOffset } = session;
    if (
      focused &&
      caret &&
      (!foreground ||
        (lastCaretOffset !== undefined &&
          (caret.start !== lastCaretOffset || caret.end !== lastCaretOffset)))
    ) {
      target.setSelectionRange(mapOffset(caret.start), mapOffset(caret.end));
      return;
    }
    if (!foreground) return;
    if (cursorOffset === text.length) target.scrollTop = target.scrollHeight;
    const canFocus =
      document.activeElement === document.body && !target.closest('[data-pane-active="false"]');
    if (!focused && !canFocus) return;
    target.setSelectionRange(cursorOffset, cursorOffset);
    session.lastCaretOffset = cursorOffset;
    if (canFocus) target.focus();
  });
}

// Even an empty span has an order: a later capture at the same caret belongs after it.
function rebasePeers(session: ActiveSession, text: string) {
  const currentText = draftText(session.draftKey);
  for (const peer of draftPeers(session)) {
    const before = session.order < peer.order;
    if (peer.cleanup?.rawDraftText === currentText) peer.cleanup.rawDraftText = text;
    const anchor = reconcileAnchor(peer.liveAnchor, currentText);
    peer.liveAnchor = reconcileAnchor(anchor, text, before ? "before" : "after");
    if (before && peer.lastCaretOffset !== undefined)
      peer.lastCaretOffset += peer.liveAnchor.liveEnd - anchor.liveEnd;
  }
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
  if (applied.text === currentText) {
    if (session === active) publish(session.state);
    return;
  }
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
    rebasePeers(session, restored);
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
  input: Pick<RemoteDictationInput, "text" | "rawText" | "cleaned" | "cleanupPending">,
  apply: CockpitStoreState["applyExternalDictation"],
) {
  dropPendingPartial(session);
  const { draftKey, liveAnchor } = session;
  const { text, rawText, cleaned, cleanupPending } = input;
  const currentText = draftText(draftKey);
  const followed = draftPeers(session).some((other) => other.order > session.order);
  const merged = applyLiveVoiceTranscript(liveAnchor, currentText, text, rawText, followed);
  const rawDraftText =
    cleaned && rawText && rawText !== text
      ? applyLiveVoiceTranscript(liveAnchor, currentText, rawText, undefined, followed).text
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
  if (cleanupPending) {
    session.liveAnchor = merged.nextAnchor;
    session.cleanup = {
      rawText: rawText ?? text,
      rawDraftText: merged.text,
      expectedUndo: useCockpitStore.getState().lastDictationUndo,
    };
  }
}

function showCleaning(session: ActiveSession) {
  if (session === active) publish({ ...snapshot, phase: "cleaning" });
  else session.state = { ...session.state, phase: "cleaning" };
}

/** Clearing a sent draft would miss text swapped in while the send is still in flight. */
function isSubmitting(draftKey: string) {
  if (!beginDraftSubmission(draftKey)) return true;
  endDraftSubmission(draftKey);
  return false;
}

/** Replaces delivered raw text with `text`, or only offers it when the user has changed the draft. */
function applyCleanedTranscript(
  session: ActiveSession,
  text: string,
  apply: CockpitStoreState["applyExternalDictation"],
) {
  const { cleanup, draftKey, liveAnchor } = session;
  if (!cleanup) return;
  const { rawText, rawDraftText } = cleanup;
  // From here on the draft writes are ours, not edits that would disarm a queued send.
  session.cleanup = undefined;
  const currentText = draftText(draftKey);
  const peers = draftPeers(session);
  const followed = peers.some((other) => other.order > session.order);
  // The visible draft includes live partials. Undo and transcript toggles must survive their cancellation.
  let committed = currentText;
  for (const peer of peers.sort((a, b) => b.order - a.order)) {
    if (!peer.cleanup) committed = restoreLiveVoiceDraft(peer.liveAnchor, committed) ?? committed;
  }
  const swapIn = (draft: string) =>
    applyLiveVoiceTranscript(liveAnchor, draft, text, rawText, followed);
  const unedited = currentText === rawDraftText;
  if (unedited && !isSubmitting(draftKey) && !isComposing(paneTextarea(draftKey))) {
    const merged = swapIn(currentText);
    if (merged.text === currentText) return;
    const saved = committed === currentText ? merged : swapIn(committed);
    writeAndRestoreCaret(session, merged, () =>
      apply({
        draftKey,
        text: merged.text,
        mode: "replace",
        previousText: saved.previousText,
        insertedText: text,
        rawText,
        cleaned: true,
        rawDraftText: committed,
        cleanedDraftText: saved.text,
      }),
    );
    return;
  }
  if (session === active) clearQueuedSubmit();
  const start = committed.indexOf(rawText);
  if (!rawText || start < 0 || start !== committed.lastIndexOf(rawText)) return;
  const { liveStart, liveEnd } = reconcileAnchor(liveAnchor, committed);
  // Edits on both sides can invalidate the anchor even when the raw words are still intact.
  const offer =
    liveStart === start && liveEnd === start + rawText.length
      ? swapIn(committed)
      : {
          text: committed.slice(0, start) + text + committed.slice(start + rawText.length),
          previousText: committed,
        };
  if (offer.text === committed) return;
  apply({
    draftKey,
    text: currentText,
    mode: "replace",
    previousText: offer.previousText,
    insertedText: rawText,
    rawDraftText: committed,
    cleanedDraftText: offer.text,
  });
}

/** The user sent, cleared or undid the raw text, so nothing is left to clean. */
function abandonCleanup(session: ActiveSession) {
  const { captureId } = session.state;
  finish(session);
  if (!captureId) return;
  void useCockpitStore
    .getState()
    .skipVoiceCleanup({ captureId })
    .catch(() => undefined);
}

function finish(session: ActiveSession, next = idle, liveDraft?: "keep" | "revert") {
  // Delivered text is no longer live: it stays, with the Undo it was delivered with.
  if (session.cleanup) dropPendingPartial(session);
  else if (liveDraft === "revert") revertLiveDraft(session);
  else if (liveDraft === "keep") keepLiveDraft(session);
  else dropPendingPartial(session);
  const { remote, captureId } = session.state;
  if (remote) remoteCapturesById.delete(captureId);
  else finalizingLocal.delete(captureId);
  if (active === session) {
    active = null;
    publish(next);
  } else if (next.errorMessage) {
    useCockpitStore.getState().setLastError(next.errorMessage);
  }
  session.stream?.unsubscribe();
}

function resetSessions(keep: boolean) {
  for (const session of sessions()) finish(session, idle, keep ? "keep" : undefined);
  if (keep) publish(idle);
  cancelledCaptureIds.clear();
}

function fail(session: ActiveSession, errorCode: string, errorMessage: string) {
  // Only the optional cleanup was lost.
  if (session.cleanup) return finish(session);
  finish(
    session,
    {
      ...idle,
      phase: "error",
      ownerDraftKey: session.draftKey,
      errorCode,
      errorMessage,
    },
    "keep",
  );
}

function current(session: ActiveSession) {
  if (active !== session && finalizingLocal.get(session.state.captureId) !== session) return false;
  if (session.epoch === useCockpitStore.getState().getVoiceRuntime().epoch) return true;
  finish(session, idle, "keep");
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
    state: idle,
    order: nextOrder++,
    epoch,
    draftKey,
    liveAnchor: createLiveVoiceAnchor(input),
    stopping: false,
  };
  active = session;
  resetLevels();
  publish({ ...idle, phase: "starting", ownerDraftKey: draftKey });
  if (!client) {
    fail(session, "disconnected", getT("shell")("Connect to the server to record audio."));
    return;
  }

  const onValue = (event: WireVoiceCaptureSessionEvent) => {
    if (!current(session)) return;
    const { captureId } = session.state;
    if (captureId && event.captureId && captureId !== event.captureId) return;
    if (
      session !== active &&
      event.type !== "completed" &&
      event.type !== "cleanupApplied" &&
      event.type !== "cleanupFailed" &&
      event.type !== "cancelled" &&
      event.type !== "error"
    )
      return;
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
        pushLevel(event);
        break;
      case "partial":
        queuePartial(session, event.text);
        break;
      case "transcribing":
        publish({
          ...snapshot,
          phase: "transcribing",
          truncatedByCap: event.truncatedByCap,
          transport: event.transport ?? null,
        });
        break;
      case "cleaning":
        publish({ ...snapshot, phase: "cleaning" });
        break;
      case "completed":
        finalizeDictation(session, event, useCockpitStore.getState().applyExternalDictation);
        if (event.cleanupPending) showCleaning(session);
        else complete(session);
        break;
      case "cleanupApplied":
        applyCleanedTranscript(
          session,
          event.text,
          useCockpitStore.getState().applyExternalDictation,
        );
        complete(session);
        break;
      case "cleanupFailed":
        complete(session);
        break;
      case "cancelled":
        finish(session, idle, "revert");
        break;
      case "error":
        fail(session, event.code, event.message);
        break;
    }
  };
  const onError = (error: unknown) => {
    if (current(session)) fail(session, "stream_error", errorMessageOf(error));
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
            fail(session, "stream_ended", getT("shell")("Voice capture ended unexpectedly."));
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
    if (session === active && current(session) && snapshot.phase === "recording")
      fail(session, "stop_failed", errorMessageOf(error));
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
  finish(active, idle, "revert");
  return true;
}

/** Clears the error or the time limit notice a finished capture left behind. */
export function dismissNotice() {
  if (!active) publish(idle);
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

function complete(session: ActiveSession) {
  const { draftKey } = session;
  const intent = session === active ? snapshot.queuedSubmitIntent : null;
  const undo = useCockpitStore.getState().lastDictationUndo;
  finish(
    session,
    session.state.truncatedByCap
      ? { ...idle, ownerDraftKey: draftKey, truncatedByCap: true }
      : idle,
  );
  if (!session.submit || !intent || undo?.draftKey !== draftKey) return;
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

function remoteSession(captureId?: string | null) {
  return captureId ? remoteCapturesById.get(captureId) : snapshot.remote ? active : null;
}

export function remoteCaptureDraftKey(captureId?: string | null) {
  return remoteSession(captureId)?.draftKey ?? (snapshot.remote ? active?.draftKey : null);
}

export function deliverRemoteDictation(
  draftKey: string,
  input: RemoteDictationInput,
  applyDictation?: CockpitStoreState["applyExternalDictation"],
) {
  const { captureId, mode, text, rawText, cleaned, cleanupReplacement } = input;
  const apply = applyDictation ?? useCockpitStore.getState().applyExternalDictation;
  const owner = remoteSession(captureId);
  if (cleanupReplacement) {
    // The session ends with its first replacement, so a repeated or unknown one finds nothing.
    if (!captureId || !owner?.cleanup) return;
    applyCleanedTranscript(owner, text, apply);
    complete(owner);
    return;
  }
  if (wasDelivered(captureId) || (captureId && cancelledCaptureIds.has(captureId))) return;
  const cleanupPending = input.cleanupPending && !!captureId && mode === "append";
  let session = captureId || owner?.draftKey === draftKey ? owner : null;
  if (cleanupPending && !session) {
    session = startRemoteSession(draftKey);
    session.state = { ...idle, remote: true, captureId, ownerDraftKey: draftKey };
    remoteCapturesById.set(captureId, session);
  }
  markDelivered(captureId ?? session?.state.captureId);
  draftKey = session?.draftKey ?? draftKey;
  if (session && mode === "append")
    finalizeDictation(session, { text, rawText, cleaned, cleanupPending }, apply);
  else {
    // Undo of a full replacement must not bring back unfinished live words.
    const previousText = session
      ? (restoreLiveVoiceDraft(session.liveAnchor, draftText(draftKey)) ?? undefined)
      : undefined;
    apply({ draftKey, text, mode, previousText, rawText, cleaned });
  }
  if (!session) return;
  if (cleanupPending) showCleaning(session);
  else complete(session);
}

export async function skipCleanup() {
  const { phase, captureId } = snapshot;
  const session = active;
  if (!session || !current(session) || phase !== "cleaning" || !captureId) return;
  try {
    await useCockpitStore.getState().skipVoiceCleanup({ captureId });
  } catch (error) {
    if (session === active && current(session))
      publish({ ...snapshot, errorMessage: errorMessageOf(error) });
  }
}

function startRemoteSession(draftKey: string): ActiveSession {
  const previous = sessions()
    .filter((other) => other.draftKey === draftKey)
    .sort((a, b) => b.order - a.order)[0];
  if (previous && !isComposing(paneTextarea(draftKey))) writePendingPartial(previous);
  const baselineText = draftText(draftKey);
  const field = paneTextarea(draftKey);
  const caret =
    field && document.activeElement === field && field.value === baselineText ? field : null;
  const after = previous && reconcileAnchor(previous.liveAnchor, baselineText).liveEnd;
  return {
    state: idle,
    order: nextOrder++,
    epoch: useCockpitStore.getState().getVoiceRuntime().epoch,
    draftKey,
    liveAnchor: createLiveVoiceAnchor({
      baselineText,
      selectionStart: after ?? caret?.selectionStart ?? baselineText.length,
      selectionEnd: after ?? caret?.selectionEnd ?? baselineText.length,
    }),
    stopping: false,
  };
}

export function remoteState(command: WireCockpitUiVoiceStateCommand, draftKey: string) {
  const { phase, captureId, startedAtMs, errorMessage, truncatedByCap, partialText } = command;
  const { transport } = command;
  let session = remoteSession(captureId);
  if (
    (wasDelivered(captureId) && !session?.cleanup) ||
    (captureId && cancelledCaptureIds.has(captureId))
  )
    return;
  if (phase === "idle") {
    // Cleanup that ran its course releases a queued send. A message marks one that was cancelled.
    if (session?.cleanup && !errorMessage) complete(session);
    else if (session) finish(session, idle, "revert");
    return;
  }
  if (phase === "error") {
    const error: VoiceSnapshot = {
      ...idle,
      remote: true,
      phase,
      captureId,
      ownerDraftKey: session?.draftKey ?? draftKey,
      errorMessage: errorMessage || getT("shell")("Voice capture failed."),
    };
    if (session) finish(session, error, "keep");
    else if (active) useCockpitStore.getState().setLastError(error.errorMessage);
    else publish(error);
    return;
  }
  if (active && active !== session && phase === "recording") {
    if (snapshot.phase === "transcribing" || snapshot.phase === "cleaning") {
      if (!snapshot.remote) finalizingLocal.set(snapshot.captureId, active);
      active = null;
    } else if (snapshot.remote) {
      // A second recording can replace a cancelled one whose idle event was coalesced away.
      finish(active, idle, "revert");
    } else return;
  }
  if (!session) {
    session = startRemoteSession(draftKey);
    remoteCapturesById.set(captureId, session);
  }
  if (!active) {
    active = session;
    resetLevels();
  }
  const previous = session.state;
  session.suspended = false;
  session.state = {
    ...previous,
    remote: true,
    phase,
    captureId,
    ownerDraftKey: session.draftKey,
    startedAtMs: startedAtMs ?? previous.startedAtMs,
    localStartedAtMs: previous.localStartedAtMs ?? startedAtMs ?? Date.now(),
    maxDurationMs:
      previous.maxDurationMs ?? useCockpitStore.getState().settings?.voice?.maxDurationMs ?? null,
    truncatedByCap: truncatedByCap ?? previous.truncatedByCap,
    transport: transport ?? previous.transport,
    errorMessage: errorMessage ?? null,
  };
  queuePartial(session, partialText);
  if (session === active) publish(session.state);
}

export function pushRemoteLevel(command: WireCockpitUiVoiceLevelCommand) {
  const { remote, phase, captureId } = snapshot;
  if (remote && phase === "recording" && captureId === command.captureId) pushLevel(command);
}

export function suspendRemoteCapture() {
  for (const session of remoteCapturesById.values()) {
    if (session.suspended) continue;
    if (!session.cleanup) keepLiveDraft(session);
    session.suspended = true;
    session.submit = undefined;
    session.stopping = false;
    session.state = { ...session.state, queuedSubmitIntent: null };
  }
  if (active && snapshot.remote) {
    active = null;
    publish(idle);
  }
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
  onRuntimeReset: () => resetSessions(true),
  actions: {
    remoteCaptureDraftKey,
    pressHotkey,
    releaseHotkey,
    remoteState,
    pushRemoteLevel,
    queueSubmitAfterVoice,
    deliverRemoteDictation,
    suspendRemoteCapture,
  },
});
useCockpitStore.subscribe((state, previous) => {
  if (previous.settings?.voice?.enabled && !state.settings?.voice?.enabled) discardCapture();
  if (state.draftsByThreadId === previous.draftsByThreadId) return;
  // Keep the marked words in place as the user types around them.
  if (active) publish(active.state);
  for (const session of sessions()) {
    if (!session.cleanup) continue;
    const text = draftText(session.draftKey);
    const { expectedUndo, rawDraftText } = session.cleanup;
    // Undo can restore exactly the selected text that was just dictated.
    const undone =
      previous.lastDictationUndo === expectedUndo &&
      state.lastDictationUndo === null &&
      text === expectedUndo?.previousText;
    if (!undone && text === rawDraftText) continue;
    if (undone || !text.trim() || text === session.liveAnchor.baselineText) abandonCleanup(session);
    else if (session === active) clearQueuedSubmit();
  }
});
