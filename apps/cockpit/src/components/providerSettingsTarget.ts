import { useCockpitStore } from "../state/cockpitStore.ts";
import type { ProvidersSectionId } from "./settings/settingsNav.tsx";

export interface ProviderSettingsTarget {
  readonly instanceId: string;
  readonly section: ProvidersSectionId;
  readonly requestId: number;
  readonly opener?: WeakRef<HTMLElement>;
}

type TargetListener = () => void;

let pendingTarget: ProviderSettingsTarget | null = null;
let activeTarget: ProviderSettingsTarget | null = null;
let nextRequestId = 0;
const listeners = new Set<TargetListener>();

function emitTargetChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Sets an ephemeral provider target and opens Settings on the Providers tab.
 * Pending intent clears on consumption; active highlight/section clears on manual change or close.
 */
export function requestProviderSettings(
  instanceId: string,
  section: ProvidersSectionId,
  opener: Element | null = globalThis.document?.activeElement ?? null,
  openTab: (tab: "providers") => void = useCockpitStore.getState().openSettingsModal,
): void {
  nextRequestId += 1;
  const target: ProviderSettingsTarget = {
    instanceId,
    section,
    requestId: nextRequestId,
    ...(opener instanceof HTMLElement ? { opener: new WeakRef(opener) } : {}),
  };
  pendingTarget = target;
  activeTarget = target;
  openTab("providers");
  emitTargetChange();
}

export function getActiveProviderSettingsTarget(): ProviderSettingsTarget | null {
  return activeTarget;
}

export function consumeProviderSettingsTarget(): ProviderSettingsTarget | null {
  const next = pendingTarget;
  pendingTarget = null;
  return next;
}

export function clearProviderSettingsTarget(): void {
  const changed = pendingTarget !== null || activeTarget !== null;
  pendingTarget = null;
  activeTarget = null;
  if (changed) emitTargetChange();
}

export function subscribeProviderSettingsTarget(listener: TargetListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
