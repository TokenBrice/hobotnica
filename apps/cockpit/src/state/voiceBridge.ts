import type {
  WireCockpitUiVoiceStateCommand,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { isImeKeyEvent } from "./cockpitHelpers.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import type { CockpitStoreState } from "./store/types.ts";

export interface RemoteDictationInput {
  readonly text: string;
  readonly mode: "append" | "replace";
  readonly rawText?: string | undefined;
  readonly cleaned?: boolean | undefined;
}

type VoiceActions = Pick<
  typeof import("./voiceSession.ts"),
  | "getVoiceSnapshot"
  | "remoteState"
  | "pressHotkey"
  | "releaseHotkey"
  | "queueSubmitAfterVoice"
  | "deliverRemoteDictation"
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

let hooks: VoiceHooks | undefined;
let recordingShortcut = false;
let pressed: string | undefined;
let loading: Promise<VoiceActions> | undefined;
// Owner of a remote capture until the lazy voice session has loaded and can answer for it.
let pendingRemoteOwner: { readonly captureId: string | null; readonly draftKey: string } | null =
  null;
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
  loading = undefined;
  pendingRemoteOwner = null;
  targets.clear();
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
  loading = undefined;
  pendingRemoteOwner = null;
  hooks?.onRuntimeReset();
}

function withVoice(run: (actions: VoiceActions) => void) {
  if (hooks?.actions) return run(hooks.actions);
  const pending = (loading ??= import("./voiceSession.ts"));
  void pending.then(
    (actions) => {
      if (loading === pending) run(actions);
    },
    () => {
      if (loading === pending) loading = undefined;
    },
  );
}

export function notifyRemoteVoiceState(
  command: WireCockpitUiVoiceStateCommand,
  activeThreadId: string | null,
) {
  const key = command.targetThreadId ?? activeThreadId ?? NEW_THREAD_DRAFT_KEY;
  if (!hooks?.actions) trackPendingRemoteOwner(command, key);
  if (command.phase === "idle" && !loading && !hooks?.actions) return;
  withVoice((actions) => {
    pendingRemoteOwner = null;
    actions.remoteState(command, key);
  });
}

function trackPendingRemoteOwner(
  { phase, captureId }: WireCockpitUiVoiceStateCommand,
  draftKey: string,
) {
  const same = pendingRemoteOwner?.captureId === captureId;
  if (phase === "idle" || phase === "error") {
    if (same || captureId === null) pendingRemoteOwner = null;
  } else if (pendingRemoteOwner === null || (!same && phase === "recording")) {
    pendingRemoteOwner = { captureId, draftKey };
  }
}

export function remoteVoiceDraftKey() {
  if (pendingRemoteOwner !== null) return pendingRemoteOwner.draftKey;
  const snapshot = hooks?.actions?.getVoiceSnapshot();
  return snapshot?.remote && snapshot.phase !== "error" ? snapshot.ownerDraftKey : null;
}

export function deliverRemoteDictation(
  draftKey: string,
  input: RemoteDictationInput,
  applyDictation?: CockpitStoreState["applyExternalDictation"],
) {
  pendingRemoteOwner = null;
  if (hooks?.actions) {
    hooks.actions.deliverRemoteDictation(draftKey, input, applyDictation);
    return;
  }
  if (loading) {
    // Queued behind the states that are still waiting for the session to load.
    withVoice((actions) => actions.deliverRemoteDictation(draftKey, input, applyDictation));
    return;
  }
  applyDictation?.({
    draftKey,
    text: input.text,
    mode: input.mode,
    rawText: input.rawText,
    cleaned: input.cleaned,
  });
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
