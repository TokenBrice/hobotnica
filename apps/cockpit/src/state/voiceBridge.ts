interface VoiceHooks {
  readonly cancelActive: () => boolean;
  readonly onRuntimeReset: () => void;
}

let hooks: VoiceHooks | undefined;

export function registerVoiceBridge(next: VoiceHooks) {
  const previous = hooks;
  hooks = next;
  return () => {
    if (hooks === next) hooks = previous;
  };
}

export function cancelActiveVoiceCapture(): boolean {
  return hooks?.cancelActive() ?? false;
}

export function notifyVoiceRuntimeReset(): void {
  hooks?.onRuntimeReset();
}
