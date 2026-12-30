import type {
  WireCockpitUiVoiceLevelCommand,
  WireCockpitUiVoiceStateCommand,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { useSyncExternalStore } from "react";
import { isImeKeyEvent } from "./cockpitHelpers.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import type { CockpitStoreState } from "./store/types.ts";

export interface RemoteDictationInput {
  readonly text: string;
  readonly mode: "append" | "replace";
  readonly rawText?: string | undefined;
  readonly cleaned?: boolean | undefined;
  readonly captureId?: string | null | undefined;
  /** Raw text whose cleaned version may still follow. */
  readonly cleanupPending?: boolean | undefined;
  /** The cleaned version of raw text delivered earlier for the same capture. */
  readonly cleanupReplacement?: boolean | undefined;
}

type VoiceActions = Pick<
  typeof import("./voiceSession.ts"),
  | "remoteCaptureDraftKey"
  | "remoteState"
  | "pushRemoteLevel"
  | "pressHotkey"
  | "releaseHotkey"
  | "queueSubmitAfterVoice"
  | "deliverRemoteDictation"
  | "suspendRemoteCapture"
>;
interface VoiceHooks {
  readonly cancelActive: () => boolean;
  readonly onRuntimeReset: () => void;
  readonly actions?: VoiceActions;
}

export interface VoicePaneTarget {
  readonly projectId: string | null;
  readonly threadId?: string | null | undefined;
  readonly getTextarea: () => HTMLTextAreaElement | null;
}

/** Offsets of the live words in a draft that the capture may still rewrite. */
export interface VoiceLiveSpan {
  readonly start: number;
  readonly end: number;
}

// Kept here so the composer can mark live words without loading the lazy voice session.
let liveSpan: VoiceLiveSpan | null = null;
let liveSpanDraftKey: string | null = null;
const liveSpanListeners = new Set<() => void>();

export function setVoiceLiveSpan(draftKey: string | null, span: VoiceLiveSpan | null) {
  if (liveSpan === span && liveSpanDraftKey === draftKey) return;
  liveSpan = span;
  liveSpanDraftKey = draftKey;
  for (const listener of liveSpanListeners) listener();
}

export const getVoiceLiveSpan = (draftKey: string) =>
  liveSpanDraftKey === draftKey ? liveSpan : null;

function subscribeLiveSpan(listener: () => void) {
  liveSpanListeners.add(listener);
  return () => liveSpanListeners.delete(listener);
}

/** Re-renders only the composer that owns the live words. */
export function useVoiceLiveSpan(draftKey: string) {
  return useSyncExternalStore(subscribeLiveSpan, () => getVoiceLiveSpan(draftKey));
}

let hooks: VoiceHooks | undefined;
let recordingShortcut = false;
let pressed: string | undefined;
let loading: Promise<VoiceActions> | undefined;
interface QueuedOperation {
  readonly run: (actions: VoiceActions) => void;
  /** Stands in when the voice session never loads. */
  readonly fallback?: (() => void) | undefined;
}
// Operations waiting for the lazy voice session, in arrival order.
let queue: QueuedOperation[] = [];
// Preserve each owner while lazy loading, even across a disconnect and replay.
const pendingRemoteOwners = new Map<string | null, string>();
let pendingActiveId: string | null = null;
const deliveredCaptureIds = new Set<string>();

export function wasDelivered(captureId: string | null | undefined) {
  return !!captureId && deliveredCaptureIds.has(captureId);
}

export function markDelivered(captureId: string | null | undefined) {
  if (!captureId) return;
  deliveredCaptureIds.add(captureId);
  if (deliveredCaptureIds.size > 32)
    deliveredCaptureIds.delete(deliveredCaptureIds.values().next().value!);
}

const targets = new Map<string, VoicePaneTarget>();

export function registerVoiceBridge(next: VoiceHooks) {
  const previous = hooks;
  hooks = next;
  return () => {
    if (hooks === next) hooks = previous;
  };
}

export const isVoiceShortcutRecorderActive = () => recordingShortcut;
export function setVoiceShortcutRecorderActive(active: boolean) {
  recordingShortcut = active;
}

export function resetVoiceBridgeForTest(): void {
  recordingShortcut = false;
  pressed = undefined;
  abandonQueue(false);
  deliveredCaptureIds.clear();
  targets.clear();
  liveSpan = null;
  liveSpanDraftKey = null;
  liveSpanListeners.clear();
}

export function registerVoicePaneTarget(draftKey: string, target: VoicePaneTarget) {
  targets.set(draftKey, target);
  return () => {
    if (targets.get(draftKey) === target) targets.delete(draftKey);
  };
}

export function getVoicePaneTarget(draftKey: string): VoicePaneTarget | undefined {
  return targets.get(draftKey);
}

export function cancelActiveVoiceCapture(): boolean {
  return hooks?.cancelActive() ?? false;
}

export function notifyVoiceRuntimeReset(): void {
  pressed = undefined;
  abandonQueue(false);
  deliveredCaptureIds.clear();
  hooks?.onRuntimeReset();
}

/** The server may keep a CLI capture running, but its state events are lost until the socket is back. */
export function notifyVoiceDisconnect(): void {
  pendingActiveId = null;
  if (loading || hooks?.actions) withVoice((actions) => actions.suspendRemoteCapture());
}

function abandonQueue(runFallbacks: boolean) {
  const abandoned = queue;
  queue = [];
  loading = undefined;
  pendingRemoteOwners.clear();
  pendingActiveId = null;
  if (runFallbacks) for (const { fallback } of abandoned) fallback?.();
}

function drainQueue(actions: VoiceActions) {
  for (let next = queue.shift(); next; next = queue.shift()) next.run(actions);
  pendingRemoteOwners.clear();
  pendingActiveId = null;
}

function withVoice(run: QueuedOperation["run"], fallback?: QueuedOperation["fallback"]) {
  queue.push({ run, fallback });
  // The session registers its actions before its import settles, so drain earlier operations first.
  if (hooks?.actions) return drainQueue(hooks.actions);
  if (loading) return;
  const pending = import("./voiceSession.ts");
  loading = pending;
  void pending.then(
    (actions) => {
      if (loading !== pending) return;
      loading = undefined;
      drainQueue(actions);
    },
    () => {
      if (loading === pending) abandonQueue(true);
    },
  );
}

export function notifyRemoteVoiceState(
  command: WireCockpitUiVoiceStateCommand,
  activeThreadId: string | null,
) {
  const { phase, captureId } = command;
  // Once loaded, the voice session itself knows which delivered captures are still being cleaned.
  if (!hooks?.actions && wasDelivered(captureId)) return;
  if (phase === "idle" && !loading && !hooks?.actions) return;
  const key = command.targetThreadId ?? activeThreadId ?? NEW_THREAD_DRAFT_KEY;
  if (!hooks?.actions) {
    if (phase === "idle" || phase === "error") {
      pendingRemoteOwners.delete(captureId ?? pendingActiveId);
    } else {
      if (!pendingRemoteOwners.has(captureId)) pendingRemoteOwners.set(captureId, key);
      if (phase === "recording" || !pendingRemoteOwners.has(pendingActiveId))
        pendingActiveId = captureId;
    }
  }
  withVoice((actions) => actions.remoteState(command, key));
}

/** Levels are only worth showing live, so none wait for the voice session to load. */
export function notifyRemoteVoiceLevel(command: WireCockpitUiVoiceLevelCommand) {
  hooks?.actions?.pushRemoteLevel(command);
}

export function remoteVoiceDraftKey(captureId?: string | null) {
  return (
    pendingRemoteOwners.get(captureId ?? pendingActiveId) ??
    hooks?.actions?.remoteCaptureDraftKey(captureId) ??
    pendingRemoteOwners.get(pendingActiveId) ??
    null
  );
}

export function deliverRemoteDictation(
  draftKey: string,
  input: RemoteDictationInput,
  applyDictation?: CockpitStoreState["applyExternalDictation"],
) {
  if (!input.cleanupPending) pendingRemoteOwners.delete(input.captureId ?? pendingActiveId);
  const applyDirectly = () => {
    // The raw text is already in a draft, and only the voice session can find it there.
    if (input.cleanupReplacement || wasDelivered(input.captureId)) return;
    markDelivered(input.captureId);
    applyDictation?.({
      draftKey,
      text: input.text,
      mode: input.mode,
      rawText: input.rawText,
      cleaned: input.cleaned,
    });
  };
  if (!loading && !hooks?.actions && !input.cleanupPending) return applyDirectly();
  withVoice(
    (actions) => actions.deliverRemoteDictation(draftKey, input, applyDictation),
    applyDirectly,
  );
}

export const queueSubmitAfterVoice: VoiceActions["queueSubmitAfterVoice"] = (...args) =>
  hooks?.actions?.queueSubmitAfterVoice(...args);

export function handleVoiceHotkeyKeyDown(
  event: KeyboardEvent,
  settings: Pick<WireServerSettings, "voice"> | null,
  activeThreadId: string | null,
) {
  const voice = settings?.voice;
  const binding = voice?.shortcut;
  if (
    !voice?.enabled ||
    !binding ||
    recordingShortcut ||
    event.repeat ||
    event.defaultPrevented ||
    isImeKeyEvent(event) ||
    event.code !== binding.code ||
    event.altKey !== binding.altKey ||
    event.ctrlKey !== binding.ctrlKey ||
    event.shiftKey !== binding.shiftKey ||
    event.metaKey !== binding.metaKey
  )
    return false;
  const key = activeThreadId ?? NEW_THREAD_DRAFT_KEY;
  const target = targets.get(key);
  pressed = event.code;
  const now = Date.now();
  withVoice((actions) => actions.pressHotkey(voice.shortcutMode, now, key, target));
  return true;
}

export function handleVoiceHotkeyKeyUp(event: KeyboardEvent) {
  // Modifiers may be released before the physical trigger.
  if (pressed !== event.code || event.repeat || isImeKeyEvent(event) || recordingShortcut) return;
  pressed = undefined;
  const now = Date.now();
  withVoice((actions) => actions.releaseHotkey(now));
}

export function handleVoiceWindowBlur() {
  if (!pressed) return;
  pressed = undefined;
  withVoice((actions) => actions.releaseHotkey(null));
}
