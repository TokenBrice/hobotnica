import { useShallow } from "zustand/react/shallow";
import { useCockpitStore } from "./cockpitStore.ts";
import { pinnedSeatKeys } from "./store/councilKeys.ts";

export function usePinnedSeatKeys(threadId: string | null) {
  return useCockpitStore(useShallow((state) => pinnedSeatKeys(state, threadId)));
}
