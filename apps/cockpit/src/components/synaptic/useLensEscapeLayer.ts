import { useEffect, useEffectEvent } from "react";

import { hasBlockingModal } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { pushEscapeLayer } from "../../state/escapeLayers.ts";
import { cancelActiveVoiceCapture } from "../../state/voiceBridge.ts";

/**
 * Registers an open lens panel as an Escape layer. The arbiter runs layers before voice capture and
 * the navigation drawer, but a lens panel sits beneath both, so it yields to them here.
 */
export function useLensEscapeLayer(open: boolean, dismiss: () => void): void {
  const dismissLatest = useEffectEvent(dismiss);
  // Registering once per opening keeps popovers opened inside the panel above it.
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- holds this panel's place in the App Escape layer stack while it is open
  useEffect(() => {
    if (!open) return;
    return pushEscapeLayer(() => {
      const state = useCockpitStore.getState();
      if (hasBlockingModal(state) || state.navOverlayOpen) return false;
      if (!cancelActiveVoiceCapture()) dismissLatest();
      return true;
    });
  }, [open]);
}
