import type { WireCockpitUiVoiceStateCommand } from "@hobotnica/contracts/cockpitWireTypes";
import { isImeKeyEvent } from "./cockpitHelpers.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";

type VoiceActions = Pick<
  typeof import("./voiceSession.ts"),
  | "getVoiceSnapshot"
  | "remoteState"
  | "pressHotkey"
  | "releaseHotkey"
  | "queueSubmitAfterVoice"
  | "completeRemoteDictation"
>;
interface VoiceHooks {
  readonly cancelActive: () => boolean;
  readonly onRuntimeReset: () => void;
  readonly actions?: VoiceActions;
}

export interface VoicePaneTarget {
  readonly projectId: string | null;
  readonly getTextarea: () => HTMLTextAreaElement | null;
}

let hooks: VoiceHooks | undefined;
let recordingShortcut = false;
let pressed: string | undefined;
let loading: Promise<VoiceActions> | undefined;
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
  targets.clear();
}

export function registerVoicePaneTarget(draftKey: string, target: VoicePaneTarget) {
  targets.set(draftKey, target);
  return () => {
    if (targets.get(draftKey) === target) targets.delete(draftKey);
  };
}

export function cancelActiveVoiceCapture(): boolean {
  return hooks?.cancelActive() ?? false;
}

export function notifyVoiceRuntimeReset(): void {
  pressed = undefined;
  loading = undefined;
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

export function notifyRemoteVoiceState(command: WireCockpitUiVoiceStateCommand) {
  if (command.phase === "idle" && !loading && !hooks?.actions) return;
  const key =
    command.targetThreadId ?? useCockpitStore.getState().activeThreadId ?? NEW_THREAD_DRAFT_KEY;
  withVoice((actions) => actions.remoteState(command, key));
}

export function remoteVoiceDraftKey() {
  const snapshot = hooks?.actions?.getVoiceSnapshot();
  return snapshot?.remote && snapshot.phase !== "error" ? snapshot.ownerDraftKey : null;
}

export function notifyRemoteDictation(draftKey: string) {
  hooks?.actions?.completeRemoteDictation(draftKey);
}

export const queueSubmitAfterVoice: VoiceActions["queueSubmitAfterVoice"] = (...args) =>
  hooks?.actions?.queueSubmitAfterVoice(...args);

export function handleVoiceHotkeyKeyDown(event: KeyboardEvent) {
  const { settings, activeThreadId } = useCockpitStore.getState();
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
