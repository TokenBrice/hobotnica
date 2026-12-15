import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import type { ProvidersSectionId } from "./settings/settingsNav.tsx";

export interface ProviderSettingsTarget {
  readonly instanceId: string;
  readonly section: ProvidersSectionId;
  readonly requestId: number;
}

type TargetListener = () => void;

let pendingTarget: ProviderSettingsTarget | null = null;
let activeTarget: ProviderSettingsTarget | null = null;
let nextRequestId = 0;
let settingsOpener: WeakRef<HTMLElement> | undefined;
const listeners = new Set<TargetListener>();

function emitTargetChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

// The opener becomes inert before the lazy modal can read document.activeElement.
export function requestGridSettings<T extends SettingsModalTab>(
  tab: T,
  opener: Element | null,
  openTab: (tab: T) => void,
): void {
  if (!useCockpitStore.getState().settingsModalOpen)
    settingsOpener = opener instanceof HTMLElement ? new WeakRef(opener) : undefined;
  openTab(tab);
}
export function getGridSettingsOpener() {
  return settingsOpener?.deref();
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
  };
  pendingTarget = target;
  activeTarget = target;
  requestGridSettings("providers", opener, openTab);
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
  settingsOpener = undefined;
  if (changed) emitTargetChange();
}

export function subscribeProviderSettingsTarget(listener: TargetListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetProviderSettingsTargetForTest(): void {
  pendingTarget = null;
  activeTarget = null;
  nextRequestId = 0;
  settingsOpener = undefined;
  listeners.clear();
}
