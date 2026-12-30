import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import type { ProvidersSectionId } from "./settings/settingsNav.tsx";

export interface ProviderSettingsTarget {
  readonly instanceId: string;
  readonly section: ProvidersSectionId;
  readonly requestId: number;
}

type TargetListener = () => void;

let activeTarget: ProviderSettingsTarget | null = null;
let consumedRequestId: number | null = null;
let nextRequestId = 0;
let settingsOpener: WeakRef<HTMLElement> | undefined;
let unsubscribeStoreClose: (() => void) | null = null;
const listeners = new Set<TargetListener>();

function emitTargetChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureCloseSubscription(): void {
  if (unsubscribeStoreClose !== null) return;
  unsubscribeStoreClose = useCockpitStore.subscribe((state, prev) => {
    if (prev.settingsModalOpen && !state.settingsModalOpen) clearProviderSettingsTarget();
  });
}

// The opener becomes inert before the lazy modal can read document.activeElement.
export function requestGridSettings<T extends SettingsModalTab>(
  tab: T,
  opener: Element | null,
  openTab: (tab: T) => void,
): void {
  if (!useCockpitStore.getState().settingsModalOpen)
    settingsOpener = opener instanceof HTMLElement ? new WeakRef(opener) : undefined;
  ensureCloseSubscription();
  openTab(tab);
}
export function getGridSettingsOpener() {
  return settingsOpener?.deref();
}

/**
 * Sets an ephemeral provider target and opens Settings on the Providers tab.
 * Active highlight/section clears on manual change, tab leave, or Settings close.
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
  activeTarget = target;
  consumedRequestId = null;
  requestGridSettings("providers", opener, openTab);
  emitTargetChange();
}

export function getActiveProviderSettingsTarget(): ProviderSettingsTarget | null {
  return activeTarget;
}

export function consumeProviderSettingsTarget(): ProviderSettingsTarget | null {
  if (activeTarget === null || consumedRequestId === activeTarget.requestId) return null;
  consumedRequestId = activeTarget.requestId;
  return activeTarget;
}

export function clearProviderSettingsTarget(): void {
  const changed = activeTarget !== null;
  activeTarget = null;
  consumedRequestId = null;
  settingsOpener = undefined;
  unsubscribeStoreClose?.();
  unsubscribeStoreClose = null;
  if (changed) emitTargetChange();
}

export function subscribeProviderSettingsTarget(listener: TargetListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetProviderSettingsTargetForTest(): void {
  activeTarget = null;
  consumedRequestId = null;
  nextRequestId = 0;
  settingsOpener = undefined;
  unsubscribeStoreClose?.();
  unsubscribeStoreClose = null;
  listeners.clear();
}
